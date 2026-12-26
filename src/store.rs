use crate::models::{AiApproval, AiAuditEntry, AiConfig, CreateNodeReq, Node};
use anyhow::{Context, Result};
use chrono::Local;
use rand::Rng;
use rusqlite::{Connection, params};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Store {
    conn: Mutex<Connection>,
}

impl Store {
    pub fn open_default() -> Result<Self> {
        let base = dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".koma");
        std::fs::create_dir_all(&base).context("failed to create ~/.koma directory")?;
        Self::open_path(&base.join("koma.db"))
    }

    pub fn open_path(path: &Path) -> Result<Self> {
        let conn = Connection::open(path).with_context(|| format!("failed to open {:?}", path))?;
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.init_schema()?;
        Ok(store)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory()?;
        let store = Self {
            conn: Mutex::new(conn),
        };
        store.init_schema()?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute_batch(
            "
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS nodes (
                id TEXT PRIMARY KEY,
                host TEXT NOT NULL,
                port INTEGER NOT NULL DEFAULT 22,
                user TEXT NOT NULL DEFAULT 'root',
                key_path TEXT NOT NULL DEFAULT '~/.ssh/id_ed25519',
                spec TEXT NOT NULL DEFAULT '',
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settings (
                k TEXT PRIMARY KEY,
                v TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS ai_approvals (
                id TEXT PRIMARY KEY,
                agent TEXT NOT NULL,
                node TEXT NOT NULL,
                tool TEXT NOT NULL,
                tier TEXT NOT NULL,
                cmd TEXT NOT NULL,
                reason TEXT NOT NULL,
                snap TEXT NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS ai_audit (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                agent TEXT NOT NULL,
                node TEXT NOT NULL,
                tool TEXT NOT NULL,
                tier TEXT NOT NULL,
                status TEXT NOT NULL,
                ms INTEGER NOT NULL DEFAULT 0,
                cmd TEXT NOT NULL,
                snap TEXT NOT NULL DEFAULT '',
                output TEXT NOT NULL DEFAULT ''
            );
            ",
        )?;

        // Ensure default AI policy & token exist
        let has_policy: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM settings WHERE k = 'ai_policy')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if !has_policy {
            conn.execute(
                "INSERT INTO settings (k, v) VALUES ('ai_policy', 'approve_writes')",
                [],
            )?;
        }

        let has_token: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM settings WHERE k = 'ai_token')",
                [],
                |r| r.get(0),
            )
            .unwrap_or(false);
        if !has_token {
            let token = generate_token();
            conn.execute(
                "INSERT INTO settings (k, v) VALUES ('ai_token', ?1)",
                params![token],
            )?;
        }

        Ok(())
    }

    pub fn list_nodes(&self) -> Result<Vec<Node>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, host, port, user, key_path, spec, created_at FROM nodes ORDER BY created_at ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(Node {
                id: r.get(0)?,
                host: r.get(1)?,
                port: r.get::<_, u16>(2)?,
                user: r.get(3)?,
                key_path: r.get(4)?,
                spec: r.get(5)?,
                created_at: r.get(6)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn get_node(&self, id: &str) -> Result<Option<Node>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, host, port, user, key_path, spec, created_at FROM nodes WHERE id = ?1",
        )?;
        let mut rows = stmt.query(params![id])?;
        if let Some(r) = rows.next()? {
            Ok(Some(Node {
                id: r.get(0)?,
                host: r.get(1)?,
                port: r.get::<_, u16>(2)?,
                user: r.get(3)?,
                key_path: r.get(4)?,
                spec: r.get(5)?,
                created_at: r.get(6)?,
            }))
        } else {
            Ok(None)
        }
    }

    pub fn upsert_node(&self, req: CreateNodeReq) -> Result<Node> {
        let now = Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
        let spec = if req.spec.trim().is_empty() {
            format!("{}@{}:{}", req.user, req.host, req.port)
        } else {
            req.spec
        };
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO nodes (id, host, port, user, key_path, spec, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
             ON CONFLICT(id) DO UPDATE SET
               host = excluded.host,
               port = excluded.port,
               user = excluded.user,
               key_path = excluded.key_path,
               spec = excluded.spec",
            params![req.id, req.host, req.port, req.user, req.key_path, spec, now],
        )?;
        Ok(Node {
            id: req.id,
            host: req.host,
            port: req.port,
            user: req.user,
            key_path: req.key_path,
            spec,
            created_at: now,
        })
    }

    pub fn delete_node(&self, id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let affected = conn.execute("DELETE FROM nodes WHERE id = ?1", params![id])?;
        Ok(affected > 0)
    }

    pub fn get_ui_state(&self, key: &str) -> Result<Option<String>> {
        let db_key = format!("ui_state:{key}");
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT v FROM settings WHERE k = ?1")?;
        let mut rows = stmt.query(params![db_key])?;
        if let Some(r) = rows.next()? {
            Ok(Some(r.get(0)?))
        } else {
            Ok(None)
        }
    }

    pub fn set_ui_state(&self, key: &str, json_str: &str) -> Result<()> {
        let db_key = format!("ui_state:{key}");
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO settings (k, v) VALUES (?1, ?2)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            params![db_key, json_str],
        )?;
        Ok(())
    }

    pub fn get_ai_config(&self) -> Result<AiConfig> {
        let conn = self.conn.lock().unwrap();
        let policy: String = conn.query_row(
            "SELECT v FROM settings WHERE k = 'ai_policy'",
            [],
            |r| r.get(0),
        )?;
        let token: String = conn.query_row(
            "SELECT v FROM settings WHERE k = 'ai_token'",
            [],
            |r| r.get(0),
        )?;
        Ok(AiConfig { policy, token })
    }

    pub fn set_ai_policy(&self, policy: &str) -> Result<AiConfig> {
        let normalized = match policy {
            "read_only" | "approve_writes" | "disabled" => policy,
            _ => "approve_writes",
        };
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (k, v) VALUES ('ai_policy', ?1)
                 ON CONFLICT(k) DO UPDATE SET v = excluded.v",
                params![normalized],
            )?;
        }
        self.get_ai_config()
    }

    pub fn rotate_ai_token(&self) -> Result<AiConfig> {
        let token = generate_token();
        {
            let conn = self.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO settings (k, v) VALUES ('ai_token', ?1)
                 ON CONFLICT(k) DO UPDATE SET v = excluded.v",
                params![token],
            )?;
        }
        self.get_ai_config()
    }

    pub fn create_approval(
        &self,
        agent: &str,
        node: &str,
        tool: &str,
        cmd: &str,
        reason: &str,
    ) -> Result<AiApproval> {
        let id = format!("apr_{}", short_hex(6));
        let snap = format!("snap-{}", short_hex(4));
        let now = Local::now().format("%m-%d %H:%M").to_string();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO ai_approvals (id, agent, node, tool, tier, cmd, reason, snap, status, created_at)
             VALUES (?1, ?2, ?3, ?4, 'L1', ?5, ?6, ?7, 'PENDING', ?8)",
            params![id, agent, node, tool, cmd, reason, snap, now],
        )?;
        Ok(AiApproval {
            id,
            agent: agent.to_string(),
            node: node.to_string(),
            tool: tool.to_string(),
            tier: "L1".to_string(),
            cmd: cmd.to_string(),
            reason: reason.to_string(),
            snap,
            status: "PENDING".to_string(),
            time: now,
        })
    }

    pub fn list_pending_approvals(&self) -> Result<Vec<AiApproval>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, agent, node, tool, tier, cmd, reason, snap, status, created_at
             FROM ai_approvals WHERE status = 'PENDING' ORDER BY rowid DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AiApproval {
                id: r.get(0)?,
                agent: r.get(1)?,
                node: r.get(2)?,
                tool: r.get(3)?,
                tier: r.get(4)?,
                cmd: r.get(5)?,
                reason: r.get(6)?,
                snap: r.get(7)?,
                status: r.get(8)?,
                time: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn resolve_approval(&self, id: &str, new_status: &str) -> Result<Option<AiApproval>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, agent, node, tool, tier, cmd, reason, snap, status, created_at
             FROM ai_approvals WHERE id = ?1 AND status = 'PENDING'",
        )?;
        let mut rows = stmt.query(params![id])?;
        let Some(r) = rows.next()? else {
            return Ok(None);
        };
        let item = AiApproval {
            id: r.get(0)?,
            agent: r.get(1)?,
            node: r.get(2)?,
            tool: r.get(3)?,
            tier: r.get(4)?,
            cmd: r.get(5)?,
            reason: r.get(6)?,
            snap: r.get(7)?,
            status: new_status.to_string(),
            time: r.get(9)?,
        };
        drop(rows);
        drop(stmt);
        conn.execute(
            "UPDATE ai_approvals SET status = ?1 WHERE id = ?2",
            params![new_status, id],
        )?;
        Ok(Some(item))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_audit(
        &self,
        agent: &str,
        node: &str,
        tool: &str,
        tier: &str,
        status: &str,
        ms: u64,
        cmd: &str,
        snap: &str,
        output: &str,
    ) -> Result<AiAuditEntry> {
        let id = format!("aud_{}", short_hex(6));
        let now = Local::now().format("%m-%d %H:%M").to_string();
        let trimmed_out: String = output.chars().take(4000).collect();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO ai_audit (id, created_at, agent, node, tool, tier, status, ms, cmd, snap, output)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![id, now, agent, node, tool, tier, status, ms as i64, cmd, snap, trimmed_out],
        )?;
        Ok(AiAuditEntry {
            id,
            time: now,
            agent: agent.to_string(),
            node: node.to_string(),
            tool: tool.to_string(),
            tier: tier.to_string(),
            status: status.to_string(),
            ms,
            cmd: cmd.to_string(),
            snap: snap.to_string(),
            output: trimmed_out,
        })
    }

    pub fn list_audit(&self, limit: usize) -> Result<Vec<AiAuditEntry>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, created_at, agent, node, tool, tier, status, ms, cmd, snap, output
             FROM ai_audit ORDER BY rowid DESC LIMIT ?1",
        )?;
        let rows = stmt.query_map(params![limit as i64], |r| {
            Ok(AiAuditEntry {
                id: r.get(0)?,
                time: r.get(1)?,
                agent: r.get(2)?,
                node: r.get(3)?,
                tool: r.get(4)?,
                tier: r.get(5)?,
                status: r.get(6)?,
                ms: r.get::<_, i64>(7)? as u64,
                cmd: r.get(8)?,
                snap: r.get(9)?,
                output: r.get(10)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }
}

fn short_hex(len: usize) -> String {
    let mut rng = rand::thread_rng();
    const CHARS: &[u8] = b"0123456789abcdef";
    (0..len)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

fn generate_token() -> String {
    format!("koma_mcp_{}", short_hex(24))
}
