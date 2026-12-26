use crate::models::{AiApproval, AiAuditEntry, AiConfig, CreateNodeReq, Node};
use anyhow::{Context, Result, bail};
use chrono::Local;
use rand::Rng;
use rusqlite::{Connection, params};
use serde_json::{Value, json};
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
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&base, std::fs::Permissions::from_mode(0o700));
        }
        let db_path = base.join("koma.db");
        let store = Self::open_path(&db_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for suffix in ["", "-wal", "-shm"] {
                let p = base.join(format!("koma.db{suffix}"));
                if p.exists() {
                    let _ = std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600));
                }
            }
        }
        Ok(store)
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
                node_target TEXT NOT NULL DEFAULT '',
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

        // Backwards-compatible migration for existing koma.db without node_target
        let _ = conn.execute(
            "ALTER TABLE ai_approvals ADD COLUMN node_target TEXT NOT NULL DEFAULT ''",
            [],
        );

        // Recover any interrupted EXECUTING approvals from a previous crash into FAILED audit entries
        {
            let mut stmt = conn.prepare(
                "SELECT id, agent, node, tool, tier, cmd, snap FROM ai_approvals WHERE status = 'EXECUTING'",
            )?;
            let interrupted: Vec<(String, String, String, String, String, String, String)> = stmt
                .query_map([], |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get(2)?,
                        r.get(3)?,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                    ))
                })?
                .filter_map(|x| x.ok())
                .collect();
            drop(stmt);

            let now = Local::now().format("%m-%d %H:%M").to_string();
            for (apr_id, agent, node, tool, tier, cmd, snap) in interrupted {
                let aud_id = format!("aud_{}", short_hex(6));
                conn.execute(
                    "UPDATE ai_approvals SET status = 'FAILED' WHERE id = ?1",
                    params![apr_id],
                )?;
                conn.execute(
                    "INSERT INTO ai_audit (id, created_at, agent, node, tool, tier, status, ms, cmd, snap, output)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'INTERRUPTED', 0, ?7, ?8, 'Daemon exited while command was executing')",
                    params![aud_id, now, agent, node, tool, tier, cmd, snap],
                )?;
            }
        }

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

    pub fn health_snapshot(&self) -> Result<(usize, usize, String)> {
        let conn = self.conn.lock().unwrap();
        let nodes: i64 = conn.query_row("SELECT COUNT(*) FROM nodes", [], |r| r.get(0))?;
        let pending: i64 = conn.query_row(
            "SELECT COUNT(*) FROM ai_approvals WHERE status = 'PENDING'",
            [],
            |r| r.get(0),
        )?;
        let policy: String = conn.query_row(
            "SELECT v FROM settings WHERE k = 'ai_policy'",
            [],
            |r| r.get(0),
        )?;
        Ok((nodes as usize, pending as usize, policy))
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
        if !req.overwrite {
            let exists: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM nodes WHERE id = ?1)",
                params![req.id],
                |r| r.get(0),
            )?;
            if exists {
                bail!("node '{}' already exists — use edit to modify it or pick another ID", req.id);
            }
        }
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

    /// Atomic read-modify-write merge on a JSON object key inside SQLite so two open windows
    /// editing different sub-keys (e.g. different nodes' proxy routes or projects) never clobber each other.
    pub fn patch_ui_state_map(&self, key: &str, field: &str, value: Option<Value>) -> Result<Value> {
        let db_key = format!("ui_state:{key}");
        let conn = self.conn.lock().unwrap();
        let current_raw: Option<String> = conn
            .query_row("SELECT v FROM settings WHERE k = ?1", params![db_key], |r| r.get(0))
            .ok();
        let mut obj = current_raw
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.as_object().cloned())
            .unwrap_or_default();
        match value {
            Some(v) => {
                obj.insert(field.to_string(), v);
            }
            None => {
                obj.remove(field);
            }
        }
        let next_val = Value::Object(obj);
        let serialized = serde_json::to_string(&next_val)?;
        conn.execute(
            "INSERT INTO settings (k, v) VALUES (?1, ?2)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            params![db_key, serialized],
        )?;
        Ok(next_val)
    }

    pub fn export_migration_bundle(&self) -> Result<Value> {
        let nodes = self.list_nodes()?;
        let mut states = serde_json::Map::new();
        for k in [
            "release_projects",
            "proxy_routes",
            "guard_alerts",
            "guard_backup",
            "certs_dns",
        ] {
            if let Some(raw) = self.get_ui_state(k)? {
                if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                    states.insert(k.to_string(), v);
                }
            }
        }
        Ok(json!({
            "schema": "koma-bundle-v1",
            "exported_at": Local::now().to_rfc3339(),
            "nodes": nodes,
            "state": states,
        }))
    }

    pub fn import_migration_bundle(&self, bundle: &Value) -> Result<usize> {
        if bundle.get("schema").and_then(|v| v.as_str()) != Some("koma-bundle-v1") {
            bail!("invalid .koma bundle schema");
        }
        let mut imported_nodes = 0usize;
        if let Some(arr) = bundle.get("nodes").and_then(|v| v.as_array()) {
            for item in arr {
                if let Ok(n) = serde_json::from_value::<Node>(item.clone()) {
                    if crate::ssh::validate_identifier(&n.id).is_ok() {
                        self.upsert_node(CreateNodeReq {
                            id: n.id,
                            host: n.host,
                            port: n.port,
                            user: n.user,
                            key_path: n.key_path,
                            spec: n.spec,
                            overwrite: true,
                        })?;
                        imported_nodes += 1;
                    }
                }
            }
        }
        if let Some(obj) = bundle.get("state").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                if matches!(
                    k.as_str(),
                    "release_projects" | "proxy_routes" | "guard_alerts" | "guard_backup" | "certs_dns"
                ) {
                    self.set_ui_state(k, &serde_json::to_string(v)?)?;
                }
            }
        }
        Ok(imported_nodes)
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
        node_target: &str,
        tool: &str,
        cmd: &str,
        reason: &str,
    ) -> Result<AiApproval> {
        let id = format!("apr_{}", short_hex(6));
        let now = Local::now().format("%m-%d %H:%M").to_string();
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO ai_approvals (id, agent, node, node_target, tool, tier, cmd, reason, snap, status, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 'L1', ?6, ?7, '', 'PENDING', ?8)",
            params![id, agent, node, node_target, tool, cmd, reason, now],
        )?;
        Ok(AiApproval {
            id,
            agent: agent.to_string(),
            node: node.to_string(),
            node_target: node_target.to_string(),
            tool: tool.to_string(),
            tier: "L1".to_string(),
            cmd: cmd.to_string(),
            reason: reason.to_string(),
            snap: String::new(),
            status: "PENDING".to_string(),
            time: now,
        })
    }

    pub fn list_pending_approvals(&self) -> Result<Vec<AiApproval>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, agent, node, node_target, tool, tier, cmd, reason, snap, status, created_at
             FROM ai_approvals WHERE status = 'PENDING' ORDER BY rowid DESC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(AiApproval {
                id: r.get(0)?,
                agent: r.get(1)?,
                node: r.get(2)?,
                node_target: r.get(3)?,
                tool: r.get(4)?,
                tier: r.get(5)?,
                cmd: r.get(6)?,
                reason: r.get(7)?,
                snap: r.get(8)?,
                status: r.get(9)?,
                time: r.get(10)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn claim_approval_for_execution(&self, id: &str) -> Result<Option<AiApproval>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, agent, node, node_target, tool, tier, cmd, reason, snap, status, created_at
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
            node_target: r.get(3)?,
            tool: r.get(4)?,
            tier: r.get(5)?,
            cmd: r.get(6)?,
            reason: r.get(7)?,
            snap: r.get(8)?,
            status: "EXECUTING".to_string(),
            time: r.get(10)?,
        };
        drop(rows);
        drop(stmt);
        conn.execute(
            "UPDATE ai_approvals SET status = 'EXECUTING' WHERE id = ?1",
            params![id],
        )?;
        Ok(Some(item))
    }

    pub fn finalize_approval_and_audit(
        &self,
        apr: &AiApproval,
        final_status: &str,
        ms: u64,
        output: &str,
    ) -> Result<AiAuditEntry> {
        let aud_id = format!("aud_{}", short_hex(6));
        let now = Local::now().format("%m-%d %H:%M").to_string();
        let trimmed_out: String = output.chars().take(4000).collect();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "UPDATE ai_approvals SET status = ?1 WHERE id = ?2",
            params![final_status, apr.id],
        )?;
        tx.execute(
            "INSERT INTO ai_audit (id, created_at, agent, node, tool, tier, status, ms, cmd, snap, output)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                aud_id,
                now,
                apr.agent,
                apr.node,
                apr.tool,
                apr.tier,
                final_status,
                ms as i64,
                apr.cmd,
                apr.snap,
                trimmed_out
            ],
        )?;
        tx.execute(
            "DELETE FROM ai_audit WHERE rowid NOT IN (SELECT rowid FROM ai_audit ORDER BY rowid DESC LIMIT 500)",
            [],
        )?;
        tx.execute(
            "DELETE FROM ai_approvals WHERE status != 'PENDING' AND status != 'EXECUTING' AND rowid NOT IN (SELECT rowid FROM ai_approvals ORDER BY rowid DESC LIMIT 500)",
            [],
        )?;
        tx.commit()?;
        Ok(AiAuditEntry {
            id: aud_id,
            time: now,
            agent: apr.agent.clone(),
            node: apr.node.clone(),
            tool: apr.tool.clone(),
            tier: apr.tier.clone(),
            status: final_status.to_string(),
            ms,
            cmd: apr.cmd.clone(),
            snap: apr.snap.clone(),
            output: trimmed_out,
        })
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
        let _ = conn.execute(
            "DELETE FROM ai_audit WHERE rowid NOT IN (SELECT rowid FROM ai_audit ORDER BY rowid DESC LIMIT 500)",
            [],
        );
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

pub fn short_hex(len: usize) -> String {
    let mut rng = rand::thread_rng();
    const CHARS: &[u8] = b"0123456789abcdef";
    (0..len)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

pub fn generate_token() -> String {
    format!("koma_mcp_{}", short_hex(24))
}
