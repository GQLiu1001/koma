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

    /// Recover any interrupted EXECUTING approvals from a previous daemon crash into FAILED audit entries.
    /// Must only be called once by the primary `koma serve` daemon startup (never by short-lived CLI commands).
    pub fn recover_interrupted_approvals(&self) -> Result<usize> {
        let conn = self.conn.lock().unwrap();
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

        let count = interrupted.len();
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
        Ok(count)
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
        let old_fp = self.get_node(id)?.map(|n| n.target_fingerprint());
        // Stamp `targetNodeFp` on any release project bound to `id` BEFORE deleting the node row so a later
        // Replace import of a different server reusing the same node ID can NEVER inherit its secrets (P0-07).
        if let Some(fp) = old_fp {
            if let Ok(Some(raw)) = self.get_ui_state("release_projects") {
                if let Ok(val) = serde_json::from_str::<Value>(&raw) {
                    let mut map = normalize_state_value_to_map(val);
                    let mut touched = false;
                    for (_pid, proj) in map.iter_mut() {
                        if proj.get("targetNodeId").and_then(|s| s.as_str()) == Some(id) {
                            if let Some(obj) = proj.as_object_mut() {
                                if !obj.contains_key("targetNodeFp") {
                                    obj.insert("targetNodeFp".to_string(), Value::String(fp.clone()));
                                    touched = true;
                                }
                            }
                        }
                    }
                    if touched {
                        let _ = self.set_ui_state("release_projects", &serde_json::to_string(&Value::Object(map))?);
                    }
                }
            }
        }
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
    /// Transparently migrates legacy JSON arrays (e.g. `ProjectCfg[]` keyed by `id`) into objects.
    pub fn patch_ui_state_map(&self, key: &str, field: &str, value: Option<Value>) -> Result<Value> {
        let db_key = format!("ui_state:{key}");
        let conn = self.conn.lock().unwrap();
        let current_raw: Option<String> = conn
            .query_row("SELECT v FROM settings WHERE k = ?1", params![db_key], |r| r.get(0))
            .ok();
        let mut obj = current_raw
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .map(normalize_state_value_to_map)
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

    /// Atomic environment-scoped update inside `ui_state:release_projects` so concurrent releases of
    /// `production` and `staging` (or concurrent env-var edits) NEVER overwrite each other, and a
    /// project deleted mid-release is NEVER resurrected (P1-11, P1-12).
    pub fn patch_release_project_env(
        &self,
        proj_id: &str,
        env_name: &str,
        project_image: Option<&str>,
        expected_target_node_id: Option<&str>,
        env_patch: &Value,
    ) -> Result<(Value, bool)> {
        let db_key = "ui_state:release_projects";
        let conn = self.conn.lock().unwrap();
        let current_raw: Option<String> = conn
            .query_row("SELECT v FROM settings WHERE k = ?1", params![db_key], |r| r.get(0))
            .ok();
        let mut obj = current_raw
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .map(normalize_state_value_to_map)
            .unwrap_or_default();

        // Support both host-scoped keys (`<nodeId>::<projId>`) and legacy unscoped keys (`<projId>`)
        // so two different SSH hosts can safely own same-named Release projects without colliding.
        let resolved_key: Option<String> = if let Some(exp_node) =
            expected_target_node_id.filter(|s| !s.trim().is_empty())
        {
            let scoped = format!("{exp_node}::{proj_id}");
            if obj.contains_key(&scoped) {
                Some(scoped)
            } else if obj
                .get(proj_id)
                .and_then(|p| p.get("targetNodeId"))
                .and_then(|s| s.as_str())
                == Some(exp_node)
            {
                Some(proj_id.to_string())
            } else {
                None
            }
        } else if obj.contains_key(proj_id) {
            Some(proj_id.to_string())
        } else {
            let matches: Vec<String> = obj
                .iter()
                .filter(|(_k, p)| p.get("id").and_then(|s| s.as_str()) == Some(proj_id))
                .map(|(k, _)| k.clone())
                .collect();
            if matches.len() == 1 {
                matches.into_iter().next()
            } else {
                None
            }
        };

        let Some(target_key) = resolved_key else {
            // Project was deleted or bound to a different host while task was in flight -> do NOT touch!
            return Ok((Value::Object(obj), false));
        };
        let Some(proj_val) = obj.get_mut(&target_key) else {
            return Ok((Value::Object(obj), false));
        };

        if let Some(img) = project_image.filter(|s| !s.trim().is_empty()) {
            if let Some(p_obj) = proj_val.as_object_mut() {
                p_obj.insert("image".to_string(), Value::String(img.to_string()));
            }
        }

        let mut env_found = false;
        if let Some(envs_arr) = proj_val.get_mut("envs").and_then(|v| v.as_array_mut()) {
            for env_item in envs_arr.iter_mut() {
                if env_item.get("name").and_then(|s| s.as_str()) == Some(env_name) {
                    if let (Some(target_env), Some(patch_obj)) =
                        (env_item.as_object_mut(), env_patch.as_object())
                    {
                        for (pk, pv) in patch_obj {
                            if pk == "appendHistory" {
                                let mut hist = target_env
                                    .get("history")
                                    .and_then(|h| h.as_array())
                                    .cloned()
                                    .unwrap_or_default();
                                hist.insert(0, pv.clone());
                                hist.truncate(6);
                                target_env.insert("history".to_string(), Value::Array(hist));
                            } else {
                                target_env.insert(pk.clone(), pv.clone());
                            }
                        }
                        env_found = true;
                    }
                    break;
                }
            }
        }

        if !env_found {
            return Ok((Value::Object(obj), false));
        }

        let next_val = Value::Object(obj);
        let serialized = serde_json::to_string(&next_val)?;
        conn.execute(
            "INSERT INTO settings (k, v) VALUES (?1, ?2)
             ON CONFLICT(k) DO UPDATE SET v = excluded.v",
            params![db_key, serialized],
        )?;
        Ok((next_val, true))
    }

    pub fn export_migration_bundle(&self, include_secrets: bool) -> Result<Value> {
        let nodes = self.list_nodes()?;
        let mut states = serde_json::Map::new();
        for k in [
            "release_projects",
            "proxy_routes",
            "guard_alerts",
            "guard_backup",
            "certs_dns",
        ] {
            if !include_secrets && k == "certs_dns" {
                continue;
            }
            if let Some(raw) = self.get_ui_state(k)? {
                if let Ok(mut v) = serde_json::from_str::<Value>(&raw) {
                    if !include_secrets {
                        redact_state_secrets(k, &mut v);
                    }
                    states.insert(k.to_string(), v);
                }
            }
        }
        Ok(json!({
            "schema": "koma-bundle-v1",
            "exported_at": Local::now().to_rfc3339(),
            "secrets_redacted": !include_secrets,
            "nodes": nodes,
            "state": states,
        }))
    }

    pub fn import_migration_bundle(&self, bundle: &Value, replace: bool) -> Result<(usize, usize)> {
        if bundle.get("schema").and_then(|v| v.as_str()) != Some("koma-bundle-v1") {
            bail!("invalid .koma bundle schema");
        }
        let secrets_redacted = bundle
            .get("secrets_redacted")
            .and_then(|v| v.as_bool())
            .unwrap_or(false);

        // Snapshot pre-import local node fingerprints so we know if a node ID changed server target (P0-08, P1-22)
        let mut pre_import_fps = std::collections::HashMap::<String, String>::new();
        for existing_node in self.list_nodes()? {
            pre_import_fps.insert(existing_node.id.clone(), existing_node.target_fingerprint());
        }

        let mut imported_nodes = 0usize;
        let mut skipped_nodes = 0usize;
        let mut conflicting_node_ids = std::collections::HashSet::<String>::new();
        let mut verified_same_target_fps = std::collections::HashMap::<String, String>::new();

        if let Some(arr) = bundle.get("nodes").and_then(|v| v.as_array()) {
            for item in arr {
                if let Ok(n) = serde_json::from_value::<Node>(item.clone()) {
                    if crate::ssh::validate_identifier(&n.id).is_ok() {
                        let incoming_fp = n.target_fingerprint();
                        if let Some(local_fp) = pre_import_fps.get(&n.id) {
                            if !replace {
                                skipped_nodes += 1;
                                if local_fp != &incoming_fp {
                                    conflicting_node_ids.insert(n.id.clone());
                                } else {
                                    verified_same_target_fps.insert(n.id.clone(), incoming_fp.clone());
                                }
                                continue;
                            } else if local_fp == &incoming_fp {
                                verified_same_target_fps.insert(n.id.clone(), incoming_fp.clone());
                            }
                        }
                        self.upsert_node(CreateNodeReq {
                            id: n.id,
                            host: n.host,
                            port: n.port,
                            user: n.user,
                            key_path: n.key_path,
                            spec: n.spec,
                            overwrite: replace,
                        })?;
                        imported_nodes += 1;
                    }
                }
            }
        }
        // Any pre-existing local node untouched by the bundle also retains its verified fingerprint
        for (nid, fp) in &pre_import_fps {
            if let Ok(Some(cur)) = self.get_node(nid) {
                if &cur.target_fingerprint() == fp {
                    verified_same_target_fps.insert(nid.clone(), fp.clone());
                }
            }
        }

        if let Some(obj) = bundle.get("state").and_then(|v| v.as_object()) {
            for (k, v) in obj {
                match k.as_str() {
                    "release_projects" | "proxy_routes" => {
                        let incoming_map = normalize_state_value_to_map(v.clone());
                        if replace {
                            let mut merged = incoming_map;
                            if secrets_redacted && k == "release_projects" {
                                if let Some(existing_raw) = self.get_ui_state(k)? {
                                    if let Ok(existing_val) = serde_json::from_str::<Value>(&existing_raw) {
                                        let existing_map = normalize_state_value_to_map(existing_val);
                                        preserve_existing_project_secrets(
                                            &mut merged,
                                            &existing_map,
                                            &verified_same_target_fps,
                                        );
                                    }
                                }
                            }
                            self.set_ui_state(k, &serde_json::to_string(&Value::Object(merged))?)?;
                        } else {
                            let mut local_map = self
                                .get_ui_state(k)?
                                .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                                .map(normalize_state_value_to_map)
                                .unwrap_or_default();
                            for (sub_k, mut sub_v) in incoming_map {
                                if k == "release_projects" {
                                    // P1-22: If bundle project targets a node ID whose local server IP differs from the bundle's node IP,
                                    // clear targetNodeId so it never auto-binds to the wrong local server!
                                    let mut eff_node = String::new();
                                    let mut eff_id = sub_k.clone();
                                    if let Some(p_obj) = sub_v.as_object_mut() {
                                        if let Some(pid) = p_obj.get("id").and_then(|s| s.as_str()) {
                                            if !pid.trim().is_empty() {
                                                eff_id = pid.to_string();
                                            }
                                        }
                                        let t_id = p_obj
                                            .get("targetNodeId")
                                            .and_then(|s| s.as_str())
                                            .unwrap_or("")
                                            .to_string();
                                        if !t_id.is_empty() && conflicting_node_ids.contains(&t_id) {
                                            p_obj.insert("targetNodeId".to_string(), Value::String(String::new()));
                                        } else {
                                            eff_node = t_id;
                                        }
                                    }
                                    // Skip if local store already has this exact (targetNodeId, projId)
                                    let dup_on_same_host = !eff_node.is_empty()
                                        && local_map.values().any(|lp| {
                                            lp.get("id").and_then(|s| s.as_str()) == Some(eff_id.as_str())
                                                && lp.get("targetNodeId").and_then(|s| s.as_str())
                                                    == Some(eff_node.as_str())
                                        });
                                    if dup_on_same_host {
                                        continue;
                                    }
                                    if local_map.contains_key(&sub_k) {
                                        if !eff_node.is_empty() {
                                            let scoped_k = format!("{eff_node}::{eff_id}");
                                            if !local_map.contains_key(&scoped_k) {
                                                local_map.insert(scoped_k, sub_v);
                                            }
                                        }
                                        continue;
                                    }
                                    local_map.insert(sub_k, sub_v);
                                } else {
                                    if local_map.contains_key(&sub_k) {
                                        continue;
                                    }
                                    local_map.insert(sub_k, sub_v);
                                }
                            }
                            self.set_ui_state(k, &serde_json::to_string(&Value::Object(local_map))?)?;
                        }
                    }
                    "guard_alerts" => {
                        if replace {
                            let mut to_save = v.clone();
                            // P1-23: Do not wipe existing local webhook URLs when replacing with a redacted bundle
                            if secrets_redacted {
                                let inc_urls_empty = to_save
                                    .get("urls")
                                    .and_then(|u| u.as_object())
                                    .map(|m| m.is_empty())
                                    .unwrap_or(true);
                                if inc_urls_empty {
                                    if let Some(old_raw) = self.get_ui_state(k)? {
                                        if let Ok(old_val) = serde_json::from_str::<Value>(&old_raw) {
                                            if let (Some(dst), Some(old_urls)) =
                                                (to_save.as_object_mut(), old_val.get("urls"))
                                            {
                                                dst.insert("urls".to_string(), old_urls.clone());
                                            }
                                        }
                                    }
                                }
                            }
                            self.set_ui_state(k, &serde_json::to_string(&to_save)?)?;
                        } else if !secrets_redacted && self.get_ui_state(k)?.is_none() {
                            self.set_ui_state(k, &serde_json::to_string(v)?)?;
                        }
                    }
                    "guard_backup" => {
                        if replace {
                            let mut to_save = v.clone();
                            // P1-23: Preserve existing offsite rclone path if redacted bundle cleared it
                            if secrets_redacted {
                                let inc_target = to_save.get("target").and_then(|s| s.as_str()).unwrap_or("local");
                                let inc_path = to_save.get("path").and_then(|s| s.as_str()).unwrap_or("");
                                if inc_target != "local" && inc_path.is_empty() {
                                    if let Some(old_raw) = self.get_ui_state(k)? {
                                        if let Ok(old_val) = serde_json::from_str::<Value>(&old_raw) {
                                            if old_val.get("target").and_then(|s| s.as_str()) == Some(inc_target) {
                                                if let (Some(dst), Some(old_path)) =
                                                    (to_save.as_object_mut(), old_val.get("path"))
                                                {
                                                    dst.insert("path".to_string(), old_path.clone());
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            self.set_ui_state(k, &serde_json::to_string(&to_save)?)?;
                        } else if self.get_ui_state(k)?.is_none() {
                            self.set_ui_state(k, &serde_json::to_string(v)?)?;
                        }
                    }
                    "certs_dns" => {
                        if !secrets_redacted && (replace || self.get_ui_state(k)?.is_none()) {
                            self.set_ui_state(k, &serde_json::to_string(v)?)?;
                        }
                    }
                    _ => {}
                }
            }
        }
        Ok((imported_nodes, skipped_nodes))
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

fn normalize_state_value_to_map(val: Value) -> serde_json::Map<String, Value> {
    match val {
        Value::Object(map) => map,
        Value::Array(arr) => {
            let mut map = serde_json::Map::new();
            for item in arr {
                if let Some(id) = item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
                {
                    map.insert(id.to_string(), item);
                }
            }
            map
        }
        _ => serde_json::Map::new(),
    }
}

fn redact_var_item(var_item: &mut Value) {
    let is_secret = var_item
        .get("secret")
        .and_then(|b| b.as_bool())
        .unwrap_or(false);
    if is_secret {
        if let Some(obj) = var_item.as_object_mut() {
            if obj.contains_key("v") {
                obj.insert("v".to_string(), Value::String(String::new()));
            }
            if obj.contains_key("value") {
                obj.insert("value".to_string(), Value::String(String::new()));
            }
        }
    }
}

fn redact_env_obj(env_cfg: &mut Value) {
    for field in ["vars", "envVars"] {
        if let Some(vars) = env_cfg.get_mut(field).and_then(|v| v.as_array_mut()) {
            for var_item in vars.iter_mut() {
                redact_var_item(var_item);
            }
        }
    }
}

fn redact_project_env_secrets(proj: &mut Value) {
    match proj.get_mut("envs") {
        Some(Value::Array(arr)) => {
            for env_cfg in arr.iter_mut() {
                redact_env_obj(env_cfg);
            }
        }
        Some(Value::Object(map)) => {
            for (_env_name, env_cfg) in map.iter_mut() {
                redact_env_obj(env_cfg);
            }
        }
        _ => {}
    }
}

fn redact_state_secrets(key: &str, val: &mut Value) {
    match key {
        "release_projects" => match val {
            Value::Object(map) => {
                for (_id, proj) in map.iter_mut() {
                    redact_project_env_secrets(proj);
                }
            }
            Value::Array(arr) => {
                for proj in arr.iter_mut() {
                    redact_project_env_secrets(proj);
                }
            }
            _ => {}
        },
        "guard_alerts" => {
            if let Some(obj) = val.as_object_mut() {
                obj.insert("urls".to_string(), json!({}));
            }
        }
        "guard_backup" => {
            if let Some(obj) = val.as_object_mut() {
                if let Some(target) = obj.get("target").and_then(|v| v.as_str()) {
                    if target != "local" {
                        if obj.contains_key("path") {
                            obj.insert("path".to_string(), Value::String(String::new()));
                        }
                        if obj.contains_key("dest") {
                            obj.insert("dest".to_string(), Value::String(String::new()));
                        }
                    }
                }
                if let Some(by_node) = obj.get_mut("byNode").and_then(|v| v.as_object_mut()) {
                    for (_nid, entry) in by_node.iter_mut() {
                        if let Some(e_obj) = entry.as_object_mut() {
                            if e_obj.get("target").and_then(|v| v.as_str()).unwrap_or("local") != "local" {
                                if e_obj.contains_key("path") {
                                    e_obj.insert("path".to_string(), Value::String(String::new()));
                                }
                            }
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn restore_vars_from_old(inc_env: &mut Value, old_env: &Value) {
    for (arr_field, key_field, val_field) in [("vars", "k", "v"), ("envVars", "key", "value")] {
        let Some(old_vars) = old_env.get(arr_field).and_then(|v| v.as_array()) else {
            continue;
        };
        let Some(inc_vars) = inc_env.get_mut(arr_field).and_then(|v| v.as_array_mut()) else {
            continue;
        };
        for var_item in inc_vars.iter_mut() {
            let is_secret = var_item.get("secret").and_then(|b| b.as_bool()).unwrap_or(false);
            let cur_val = var_item.get(val_field).and_then(|s| s.as_str()).unwrap_or("");
            let var_key = var_item.get(key_field).and_then(|s| s.as_str()).unwrap_or("");
            if is_secret && cur_val.is_empty() && !var_key.is_empty() {
                if let Some(old_val) = old_vars.iter().find_map(|ov| {
                    if ov.get(key_field).and_then(|s| s.as_str()) == Some(var_key) {
                        ov.get(val_field).and_then(|s| s.as_str())
                    } else {
                        None
                    }
                }) {
                    if !old_val.is_empty() {
                        if let Some(obj) = var_item.as_object_mut() {
                            obj.insert(val_field.to_string(), Value::String(old_val.to_string()));
                        }
                    }
                }
            }
        }
    }
}

fn image_repo_without_tag(img: &str) -> &str {
    let trimmed = img.trim();
    let slash = trimmed.rfind('/');
    let colon = trimmed.rfind(':');
    match (slash, colon) {
        (Some(s), Some(c)) if c > s => &trimmed[..c],
        (None, Some(c)) => &trimmed[..c],
        _ => trimmed,
    }
}

fn preserve_existing_project_secrets(
    incoming: &mut serde_json::Map<String, Value>,
    existing: &serde_json::Map<String, Value>,
    verified_same_target_fps: &std::collections::HashMap<String, String>,
) {
    for (proj_key, inc_proj) in incoming.iter_mut() {
        let inc_id = inc_proj
            .get("id")
            .and_then(|s| s.as_str())
            .unwrap_or(proj_key.as_str());
        let inc_node = inc_proj.get("targetNodeId").and_then(|s| s.as_str()).unwrap_or("");
        let old_proj_opt = existing.get(proj_key).or_else(|| {
            if inc_node.is_empty() {
                return None;
            }
            existing.values().find(|op| {
                op.get("id").and_then(|s| s.as_str()) == Some(inc_id)
                    && op.get("targetNodeId").and_then(|s| s.as_str()) == Some(inc_node)
            })
        });
        let Some(old_proj) = old_proj_opt else {
            continue;
        };
        // P0-07 & P0-08: Only restore local secrets if:
        // 1. `targetNodeId` matches AND existed continuously before & after import with the EXACT SAME `user@host:port` fingerprint!
        // 2. If `old_proj` carried a stamped `targetNodeFp` (e.g. from prior node deletion), it ALSO matches that exact fingerprint!
        // 3. Base image repository matches!
        let inc_node = inc_proj.get("targetNodeId").and_then(|s| s.as_str()).unwrap_or("");
        let old_node = old_proj.get("targetNodeId").and_then(|s| s.as_str()).unwrap_or("");
        if inc_node.is_empty() || inc_node != old_node {
            continue;
        }
        let Some(verified_fp) = verified_same_target_fps.get(inc_node) else {
            continue;
        };
        if let Some(old_stamped_fp) = old_proj
            .get("targetNodeFp")
            .and_then(|s| s.as_str())
            .filter(|s| !s.is_empty())
        {
            if old_stamped_fp != verified_fp {
                continue;
            }
        }
        let inc_repo = image_repo_without_tag(inc_proj.get("image").and_then(|s| s.as_str()).unwrap_or(""));
        let old_repo = image_repo_without_tag(old_proj.get("image").and_then(|s| s.as_str()).unwrap_or(""));
        if !inc_repo.is_empty() && !old_repo.is_empty() && inc_repo != old_repo {
            continue;
        }
        match (inc_proj.get_mut("envs"), old_proj.get("envs")) {
            (Some(Value::Array(inc_arr)), Some(Value::Array(old_arr))) => {
                for inc_env in inc_arr.iter_mut() {
                    let Some(env_name) = inc_env.get("name").and_then(|s| s.as_str()) else {
                        continue;
                    };
                    if let Some(old_env) = old_arr
                        .iter()
                        .find(|oe| oe.get("name").and_then(|s| s.as_str()) == Some(env_name))
                    {
                        restore_vars_from_old(inc_env, old_env);
                    }
                }
            }
            (Some(Value::Object(inc_envs)), Some(Value::Object(old_envs))) => {
                for (env_name, inc_env) in inc_envs.iter_mut() {
                    if let Some(old_env) = old_envs.get(env_name) {
                        restore_vars_from_old(inc_env, old_env);
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn patch_ui_state_migrates_legacy_array_without_losing_projects() {
        let store = Store::open_in_memory().unwrap();
        let legacy = json!([
            { "id": "proj-a", "name": "Alpha" },
            { "id": "proj-b", "name": "Beta" },
            { "id": "proj-c", "name": "Gamma" }
        ]);
        store
            .set_ui_state("release_projects", &serde_json::to_string(&legacy).unwrap())
            .unwrap();

        let after_edit = store
            .patch_ui_state_map(
                "release_projects",
                "proj-a",
                Some(json!({ "id": "proj-a", "name": "Alpha v2" })),
            )
            .unwrap();
        let map = after_edit.as_object().unwrap();
        assert_eq!(map.len(), 3);
        assert_eq!(map["proj-a"]["name"], "Alpha v2");
        assert_eq!(map["proj-b"]["name"], "Beta");
        assert_eq!(map["proj-c"]["name"], "Gamma");

        // Also test when first post-upgrade operation is deleting proj-a
        store
            .set_ui_state("release_projects", &serde_json::to_string(&legacy).unwrap())
            .unwrap();
        let after_del = store
            .patch_ui_state_map("release_projects", "proj-a", None)
            .unwrap();
        let map_del = after_del.as_object().unwrap();
        assert_eq!(map_del.len(), 2);
        assert!(map_del.contains_key("proj-b"));
        assert!(map_del.contains_key("proj-c"));
    }

    #[test]
    fn export_redacts_secrets_by_default_and_import_merges_safely() {
        let store = Store::open_in_memory().unwrap();
        store
            .upsert_node(CreateNodeReq {
                id: "edge-1".into(),
                host: "198.51.100.10".into(),
                port: 22,
                user: "root".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: String::new(),
                overwrite: false,
            })
            .unwrap();
        store
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({
                    "app-a": {
                        "id": "app-a",
                        "targetNodeId": "edge-1",
                        "image": "ghcr.io/example/app-a:v1",
                        "envs": [
                            {
                                "name": "production",
                                "vars": [
                                    { "k": "PUBLIC_MODE", "v": "prod", "secret": false },
                                    { "k": "DB_PASS", "v": "super-secret", "secret": true }
                                ]
                            }
                        ]
                    }
                }))
                .unwrap(),
            )
            .unwrap();
        store
            .set_ui_state(
                "certs_dns",
                &serde_json::to_string(&json!({ "cloudflare": { "key": "cf_k", "sec": "cf_s" } })).unwrap(),
            )
            .unwrap();
        store
            .set_ui_state(
                "guard_alerts",
                &serde_json::to_string(&json!({ "urls": { "bark": "https://api.day.app/secret" }, "rules": { "down": true } })).unwrap(),
            )
            .unwrap();

        let redacted = store.export_migration_bundle(false).unwrap();
        assert_eq!(redacted["secrets_redacted"], true);
        assert!(redacted["state"].get("certs_dns").is_none());
        assert_eq!(redacted["state"]["guard_alerts"]["urls"], json!({}));
        assert_eq!(
            redacted["state"]["release_projects"]["app-a"]["envs"][0]["vars"][1]["v"],
            ""
        );

        let full = store.export_migration_bundle(true).unwrap();
        assert_eq!(full["secrets_redacted"], false);
        assert_eq!(full["state"]["certs_dns"]["cloudflare"]["sec"], "cf_s");
        assert_eq!(
            full["state"]["release_projects"]["app-a"]["envs"][0]["vars"][1]["v"],
            "super-secret"
        );

        // Merge import into another store that already has app-local and edge-1
        let target = Store::open_in_memory().unwrap();
        target
            .upsert_node(CreateNodeReq {
                id: "edge-1".into(),
                host: "203.0.113.99".into(),
                port: 22,
                user: "ubuntu".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: String::new(),
                overwrite: false,
            })
            .unwrap();
        target
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({ "app-local": { "id": "app-local" } })).unwrap(),
            )
            .unwrap();

        let (imported, skipped) = target.import_migration_bundle(&redacted, false).unwrap();
        assert_eq!(imported, 0);
        assert_eq!(skipped, 1);
        assert_eq!(target.get_node("edge-1").unwrap().unwrap().host, "203.0.113.99");

        let merged_raw = target.get_ui_state("release_projects").unwrap().unwrap();
        let merged_val: Value = serde_json::from_str(&merged_raw).unwrap();
        assert!(merged_val.get("app-local").is_some());
        assert!(merged_val.get("app-a").is_some());
        // P1-22: Because edge-1 pointed to 198.51.100.10 in bundle vs 203.0.113.99 locally, app-a must NOT silently bind to local edge-1!
        assert_eq!(merged_val["app-a"]["targetNodeId"], "");

        // P0-08: Replace with redacted bundle pointing to a DIFFERENT server must NOT inject local server A secrets into server B!
        let server_a = Store::open_in_memory().unwrap();
        server_a
            .upsert_node(CreateNodeReq {
                id: "prod".into(),
                host: "198.51.100.1".into(),
                port: 22,
                user: "root".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: String::new(),
                overwrite: false,
            })
            .unwrap();
        server_a
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({
                    "api": {
                        "id": "api",
                        "targetNodeId": "prod",
                        "image": "ghcr.io/org/api:v1",
                        "envs": [{ "name": "production", "vars": [{ "k": "DB_PASS", "v": "server-a-secret", "secret": true }] }]
                    }
                }))
                .unwrap(),
            )
            .unwrap();
        server_a
            .set_ui_state(
                "guard_alerts",
                &serde_json::to_string(&json!({ "urls": { "bark": "https://api.day.app/keepme" }, "rules": { "down": true } }))
                    .unwrap(),
            )
            .unwrap();

        let incoming_from_b = json!({
            "schema": "koma-bundle-v1",
            "secrets_redacted": true,
            "nodes": [{
                "id": "prod",
                "host": "203.0.113.222",
                "port": 22,
                "user": "root",
                "key_path": "~/.ssh/id_ed25519",
                "spec": "",
                "created_at": "2026-12-27"
            }],
            "state": {
                "release_projects": {
                    "api": {
                        "id": "api",
                        "targetNodeId": "prod",
                        "image": "ghcr.io/org/api:v2",
                        "envs": [{ "name": "production", "vars": [{ "k": "DB_PASS", "v": "", "secret": true }] }]
                    }
                },
                "guard_alerts": { "urls": {}, "rules": { "down": false } }
            }
        });
        server_a.import_migration_bundle(&incoming_from_b, true).unwrap();
        let after_replace: Value =
            serde_json::from_str(&server_a.get_ui_state("release_projects").unwrap().unwrap()).unwrap();
        assert_eq!(after_replace["api"]["envs"][0]["vars"][0]["v"], "");
        // P1-23: Redacted replace preserved existing local alert webhook URLs
        let alerts_after: Value =
            serde_json::from_str(&server_a.get_ui_state("guard_alerts").unwrap().unwrap()).unwrap();
        assert_eq!(alerts_after["urls"]["bark"], "https://api.day.app/keepme");

        // P0-07: Deleting Host A (`prod`), then Replace-importing redacted bundle with `prod` -> Host B
        // (even if user manually pre-created `prod` -> Host B!) MUST NEVER inherit Host A's secrets!
        let del_case = Store::open_in_memory().unwrap();
        del_case
            .upsert_node(CreateNodeReq {
                id: "prod".into(),
                host: "198.51.100.1".into(),
                port: 22,
                user: "root".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: String::new(),
                overwrite: false,
            })
            .unwrap();
        del_case
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({
                    "api": {
                        "id": "api",
                        "targetNodeId": "prod",
                        "image": "ghcr.io/org/api:v1",
                        "envs": [{ "name": "production", "vars": [{ "k": "DB_PASS", "v": "host-a-only-secret", "secret": true }] }]
                    }
                }))
                .unwrap(),
            )
            .unwrap();
        assert!(del_case.delete_node("prod").unwrap());
        del_case.import_migration_bundle(&incoming_from_b, true).unwrap();
        let after_del_replace: Value =
            serde_json::from_str(&del_case.get_ui_state("release_projects").unwrap().unwrap()).unwrap();
        assert_eq!(after_del_replace["api"]["envs"][0]["vars"][0]["v"], "");
    }

    #[test]
    fn atomic_env_patch_isolates_environments_and_does_not_resurrect_deleted_projects() {
        let store = Store::open_in_memory().unwrap();
        store
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({
                    "shop": {
                        "id": "shop",
                        "targetNodeId": "node-1",
                        "image": "repo/shop:v1",
                        "envs": [
                            { "name": "production", "activeSlot": "blue", "vars": [{ "k": "A", "v": "1", "secret": false }] },
                            { "name": "staging", "activeSlot": null, "vars": [{ "k": "B", "v": "2", "secret": false }] }
                        ]
                    }
                }))
                .unwrap(),
            )
            .unwrap();

        let (updated, applied) = store
            .patch_release_project_env(
                "shop",
                "production",
                Some("repo/shop:v2"),
                Some("node-1"),
                &json!({
                    "activeSlot": "green",
                    "deployedImage": "repo/shop:v2",
                    "appendHistory": { "image": "repo/shop:v2", "slot": "green", "at": "09:30" }
                }),
            )
            .unwrap();
        assert!(applied);
        assert_eq!(updated["shop"]["envs"][0]["activeSlot"], "green");
        assert_eq!(updated["shop"]["envs"][0]["vars"][0]["v"], "1");
        assert_eq!(updated["shop"]["envs"][1]["vars"][0]["v"], "2");

        // P1-07: If project was rebound to `node-2` mid-release, patch from `node-1` MUST NOT apply!
        let (_, wrong_node_applied) = store
            .patch_release_project_env(
                "shop",
                "production",
                Some("repo/shop:v9"),
                Some("node-2"),
                &json!({ "activeSlot": "blue" }),
            )
            .unwrap();
        assert!(!wrong_node_applied);

        // Deleting project then running late env patch must NOT resurrect deleted project (P1-11)
        store.patch_ui_state_map("release_projects", "shop", None).unwrap();
        let (after_late, late_applied) = store
            .patch_release_project_env(
                "shop",
                "staging",
                Some("repo/shop:v3"),
                Some("node-1"),
                &json!({ "activeSlot": "blue" }),
            )
            .unwrap();
        assert!(!late_applied);
        assert!(after_late.get("shop").is_none());
    }

    #[test]
    fn opening_store_does_not_interrupt_in_flight_approvals() {
        let tmp = std::env::temp_dir().join(format!("koma_test_{}.db", short_hex(8)));
        let s1 = Store::open_path(&tmp).unwrap();
        let apr = s1
            .create_approval("agent", "n1", "root@127.0.0.1:22", "exec", "uptime", "check")
            .unwrap();
        let claimed = s1.claim_approval_for_execution(&apr.id).unwrap().unwrap();
        assert_eq!(claimed.status, "EXECUTING");

        // Second handle (simulating `koma nodes` or `koma mcp`) must NOT mark EXECUTING as FAILED
        let _s2 = Store::open_path(&tmp).unwrap();
        let audit_during = s1.list_audit(10).unwrap();
        assert!(audit_during.is_empty());

        // Explicit daemon crash recovery marks it INTERRUPTED
        let recovered = s1.recover_interrupted_approvals().unwrap();
        assert_eq!(recovered, 1);
        let audit_after = s1.list_audit(10).unwrap();
        assert_eq!(audit_after[0].status, "INTERRUPTED");
        let _ = std::fs::remove_file(tmp);
    }

    #[test]
    fn per_host_release_projects_isolate_same_project_name_across_nodes() {
        let store = Store::open_in_memory().unwrap();
        store
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({
                    "host-a::api": {
                        "id": "api",
                        "targetNodeId": "host-a",
                        "image": "reg.example.com/ns/api:v1",
                        "envs": [{ "name": "prod", "activeSlot": "blue", "vars": [{ "k": "REGION", "v": "east", "secret": false }] }]
                    },
                    "host-b::api": {
                        "id": "api",
                        "targetNodeId": "host-b",
                        "image": "ghcr.io/ns/api:v1",
                        "envs": [{ "name": "prod", "activeSlot": null, "vars": [{ "k": "REGION", "v": "west", "secret": false }] }]
                    }
                }))
                .unwrap(),
            )
            .unwrap();

        let (updated, applied) = store
            .patch_release_project_env(
                "api",
                "prod",
                Some("ghcr.io/ns/api:v2"),
                Some("host-b"),
                &json!({ "activeSlot": "green", "deployedImage": "ghcr.io/ns/api:v2" }),
            )
            .unwrap();
        assert!(applied);
        assert_eq!(updated["host-b::api"]["envs"][0]["activeSlot"], "green");
        assert_eq!(updated["host-b::api"]["image"], "ghcr.io/ns/api:v2");
        // Host A's same-named project must remain completely untouched!
        assert_eq!(updated["host-a::api"]["envs"][0]["activeSlot"], "blue");
        assert_eq!(updated["host-a::api"]["image"], "reg.example.com/ns/api:v1");
        assert_eq!(updated["host-a::api"]["envs"][0]["vars"][0]["v"], "east");

        let raw = store.get_ui_state("release_projects").unwrap();
        crate::ops::check_release_prefix_collision(raw.as_deref(), "host-b", "api", "prod").unwrap();
        crate::ops::check_release_prefix_collision(raw.as_deref(), "host-a", "api", "prod").unwrap();
    }
}
