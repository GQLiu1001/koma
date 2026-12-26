use crate::ssh::{self, validate_identifier, validate_ip, validate_runtime};
use crate::store::Store;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Debug, Deserialize)]
pub struct JsonRpcReq {
    #[allow(dead_code)]
    pub jsonrpc: Option<String>,
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Serialize)]
pub struct JsonRpcResp {
    pub jsonrpc: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<Value>,
}

impl JsonRpcResp {
    fn ok(id: Option<Value>, result: Value) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn err(id: Option<Value>, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0",
            id,
            result: None,
            error: Some(json!({ "code": code, "message": message.into() })),
        }
    }
}

pub fn tool_definitions() -> Value {
    json!([
        {
            "name": "koma_list_nodes",
            "description": "[L0 READ] List all SSH nodes registered in KOMA.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": "koma_node_metrics",
            "description": "[L0 READ] Fetch live CPU load, memory, disk, and uptime from a node over SSH.",
            "inputSchema": {
                "type": "object",
                "required": ["node"],
                "properties": { "node": { "type": "string", "description": "Node ID" } }
            }
        },
        {
            "name": "koma_list_containers",
            "description": "[L0 READ] List Podman or Docker containers on a node.",
            "inputSchema": {
                "type": "object",
                "required": ["node"],
                "properties": {
                    "node": { "type": "string" },
                    "runtime": { "type": "string", "enum": ["podman", "docker"], "default": "podman" }
                }
            }
        },
        {
            "name": "koma_container_logs",
            "description": "[L0 READ] Fetch recent container logs (10-1000 lines).",
            "inputSchema": {
                "type": "object",
                "required": ["node", "name"],
                "properties": {
                    "node": { "type": "string" },
                    "runtime": { "type": "string", "enum": ["podman", "docker"], "default": "podman" },
                    "name": { "type": "string" },
                    "tail": { "type": "integer", "default": 200 }
                }
            }
        },
        {
            "name": "koma_auth_logs",
            "description": "[L0 READ] Inspect recent SSH authentication / brute-force log lines on a node.",
            "inputSchema": {
                "type": "object",
                "required": ["node"],
                "properties": { "node": { "type": "string" } }
            }
        },
        {
            "name": "koma_container_action",
            "description": "[L1 WRITE - REQUIRES APPROVAL] Queue restart/stop/start for a container on a node.",
            "inputSchema": {
                "type": "object",
                "required": ["node", "name", "action"],
                "properties": {
                    "node": { "type": "string" },
                    "runtime": { "type": "string", "enum": ["podman", "docker"], "default": "podman" },
                    "name": { "type": "string" },
                    "action": { "type": "string", "enum": ["restart", "stop", "start"] },
                    "reason": { "type": "string" }
                }
            }
        },
        {
            "name": "koma_firewall_ban",
            "description": "[L1 WRITE - REQUIRES APPROVAL] Queue a UFW / Fail2Ban IP ban on a node.",
            "inputSchema": {
                "type": "object",
                "required": ["node", "ip"],
                "properties": {
                    "node": { "type": "string" },
                    "ip": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }
        },
        {
            "name": "koma_exec_command",
            "description": "[L1 WRITE - REQUIRES APPROVAL] Queue an audited shell command for human approval before execution.",
            "inputSchema": {
                "type": "object",
                "required": ["node", "command"],
                "properties": {
                    "node": { "type": "string" },
                    "command": { "type": "string" },
                    "reason": { "type": "string" }
                }
            }
        }
    ])
}

pub async fn handle_rpc(store: &Arc<Store>, req: JsonRpcReq, agent_name: &str) -> Option<JsonRpcResp> {
    // JSON-RPC 2.0 notifications (no id, or notifications/*) MUST NOT produce a response
    if req.id.is_none() || req.method.starts_with("notifications/") {
        return None;
    }

    let cfg = match store.get_ai_config() {
        Ok(c) => c,
        Err(e) => return Some(JsonRpcResp::err(req.id, -32603, format!("store error: {e}"))),
    };

    if cfg.policy == "disabled" && req.method == "tools/call" {
        return Some(JsonRpcResp::err(
            req.id,
            -32001,
            "KOMA AI Ops channel is currently DISABLED",
        ));
    }

    let resp = match req.method.as_str() {
        "initialize" => JsonRpcResp::ok(
            req.id,
            json!({
                "protocolVersion": "2025-03-26",
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "koma-mcp", "version": env!("CARGO_PKG_VERSION") }
            }),
        ),
        "ping" => JsonRpcResp::ok(req.id, json!({})),
        "tools/list" => JsonRpcResp::ok(req.id, json!({ "tools": tool_definitions() })),
        "tools/call" => {
            let tool = req
                .params
                .get("name")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let args = req
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            execute_tool_call(store, &cfg.policy, req.id, agent_name, tool, &args).await
        }
        other => JsonRpcResp::err(req.id, -32601, format!("method not found: {other}")),
    };
    Some(resp)
}

fn tool_text(text: String, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text }],
        "isError": is_error
    })
}

async fn execute_tool_call(
    store: &Arc<Store>,
    policy: &str,
    id: Option<Value>,
    agent: &str,
    tool: &str,
    args: &Value,
) -> JsonRpcResp {
    let arg_str = |k: &str| args.get(k).and_then(|v| v.as_str()).unwrap_or("").trim();

    match tool {
        // ---------- L0 READ-ONLY TOOLS (AUTO-APPROVED) ----------
        "koma_list_nodes" => {
            let nodes = store.list_nodes().unwrap_or_default();
            let _ = store.record_audit(agent, "-", tool, "L0", "OK", 1, "list_nodes", "", "");
            let payload = serde_json::to_string_pretty(&nodes).unwrap_or_default();
            JsonRpcResp::ok(id, tool_text(payload, false))
        }
        "koma_node_metrics" => {
            let node_id = arg_str("node");
            let Ok(Some(node)) = store.get_node(node_id) else {
                return JsonRpcResp::ok(id, tool_text(format!("node not found: {node_id}"), true));
            };
            let t0 = std::time::Instant::now();
            let tel = ssh::collect_telemetry(&node).await;
            let ms = t0.elapsed().as_millis() as u64;
            let status = if tel.live { "OK" } else { "ERR" };
            let _ = store.record_audit(
                agent,
                node_id,
                tool,
                "L0",
                status,
                ms,
                "collect_telemetry",
                "",
                tel.error.as_deref().unwrap_or(""),
            );
            JsonRpcResp::ok(
                id,
                tool_text(serde_json::to_string_pretty(&tel).unwrap_or_default(), !tel.live),
            )
        }
        "koma_list_containers" => {
            let node_id = arg_str("node");
            let rt = if arg_str("runtime").is_empty() {
                "podman"
            } else {
                arg_str("runtime")
            };
            let Ok(Some(node)) = store.get_node(node_id) else {
                return JsonRpcResp::ok(id, tool_text(format!("node not found: {node_id}"), true));
            };
            let t0 = std::time::Instant::now();
            match ssh::list_containers(&node, rt).await {
                Ok(list) => {
                    let ms = t0.elapsed().as_millis() as u64;
                    let _ = store.record_audit(agent, node_id, tool, "L0", "OK", ms, &format!("{rt} ps -a"), "", "");
                    JsonRpcResp::ok(id, tool_text(serde_json::to_string_pretty(&list).unwrap_or_default(), false))
                }
                Err(e) => {
                    let _ = store.record_audit(agent, node_id, tool, "L0", "ERR", 0, &format!("{rt} ps -a"), "", &e.to_string());
                    JsonRpcResp::ok(id, tool_text(e.to_string(), true))
                }
            }
        }
        "koma_container_logs" => {
            let node_id = arg_str("node");
            let rt = if arg_str("runtime").is_empty() {
                "podman"
            } else {
                arg_str("runtime")
            };
            let name = arg_str("name");
            let tail = args.get("tail").and_then(|v| v.as_u64()).unwrap_or(200) as u32;
            let Ok(Some(node)) = store.get_node(node_id) else {
                return JsonRpcResp::ok(id, tool_text(format!("node not found: {node_id}"), true));
            };
            let t0 = std::time::Instant::now();
            match ssh::container_logs(&node, rt, name, tail).await {
                Ok(out) => {
                    let ms = t0.elapsed().as_millis() as u64;
                    let _ = store.record_audit(agent, node_id, tool, "L0", "OK", ms, &format!("{rt} logs --tail {tail} {name}"), "", "");
                    JsonRpcResp::ok(id, tool_text(out, false))
                }
                Err(e) => {
                    let _ = store.record_audit(agent, node_id, tool, "L0", "ERR", 0, &format!("{rt} logs --tail {tail} {name}"), "", &e.to_string());
                    JsonRpcResp::ok(id, tool_text(e.to_string(), true))
                }
            }
        }
        "koma_auth_logs" => {
            let node_id = arg_str("node");
            let Ok(Some(node)) = store.get_node(node_id) else {
                return JsonRpcResp::ok(id, tool_text(format!("node not found: {node_id}"), true));
            };
            let t0 = std::time::Instant::now();
            match ssh::collect_auth_logs(&node).await {
                Ok(rows) => {
                    let ms = t0.elapsed().as_millis() as u64;
                    let _ = store.record_audit(agent, node_id, tool, "L0", "OK", ms, "collect_auth_logs", "", "");
                    JsonRpcResp::ok(id, tool_text(serde_json::to_string_pretty(&rows).unwrap_or_default(), false))
                }
                Err(e) => {
                    let _ = store.record_audit(agent, node_id, tool, "L0", "ERR", 0, "collect_auth_logs", "", &e.to_string());
                    JsonRpcResp::ok(id, tool_text(e.to_string(), true))
                }
            }
        }

        // ---------- L1 WRITE TOOLS (POLICY & TARGET-BOUND HUMAN APPROVAL GUARDRAIL) ----------
        "koma_container_action" => {
            if policy == "read_only" {
                return JsonRpcResp::ok(id, tool_text("BLOCKED: KOMA AI policy is READ_ONLY".into(), true));
            }
            let node_id = arg_str("node");
            let rt = match validate_runtime(if arg_str("runtime").is_empty() { "podman" } else { arg_str("runtime") }) {
                Ok(r) => r,
                Err(e) => return JsonRpcResp::ok(id, tool_text(e.to_string(), true)),
            };
            let name = arg_str("name");
            if let Err(e) = validate_identifier(name) {
                return JsonRpcResp::ok(id, tool_text(e.to_string(), true));
            }
            let action = match arg_str("action") {
                a @ ("restart" | "stop" | "start") => a,
                other => return JsonRpcResp::ok(id, tool_text(format!("invalid action: {other}"), true)),
            };
            let reason = if arg_str("reason").is_empty() {
                "AI requested container lifecycle action"
            } else {
                arg_str("reason")
            };
            let cmd = format!("{rt} {action} {name}");
            queue_l1_approval(store, id, agent, node_id, tool, &cmd, reason)
        }
        "koma_firewall_ban" => {
            if policy == "read_only" {
                return JsonRpcResp::ok(id, tool_text("BLOCKED: KOMA AI policy is READ_ONLY".into(), true));
            }
            let node_id = arg_str("node");
            let ip = arg_str("ip");
            if let Err(e) = validate_ip(ip) {
                return JsonRpcResp::ok(id, tool_text(e.to_string(), true));
            }
            let reason = if arg_str("reason").is_empty() {
                "Suspicious SSH brute-force activity"
            } else {
                arg_str("reason")
            };
            let cmd = format!("sudo ufw insert 1 deny from {ip}");
            queue_l1_approval(store, id, agent, node_id, tool, &cmd, reason)
        }
        "koma_exec_command" => {
            if policy == "read_only" {
                return JsonRpcResp::ok(id, tool_text("BLOCKED: KOMA AI policy is READ_ONLY".into(), true));
            }
            let node_id = arg_str("node");
            // Preserve multi-line formatting while ensuring non-empty
            let raw_command = args.get("command").and_then(|v| v.as_str()).unwrap_or("");
            if raw_command.trim().is_empty() {
                return JsonRpcResp::ok(id, tool_text("command is required".into(), true));
            }
            let reason = if arg_str("reason").is_empty() {
                "AI requested shell command execution"
            } else {
                arg_str("reason")
            };
            queue_l1_approval(store, id, agent, node_id, tool, raw_command, reason)
        }
        unknown => JsonRpcResp::err(id, -32602, format!("unknown tool: {unknown}")),
    }
}

fn queue_l1_approval(
    store: &Arc<Store>,
    id: Option<Value>,
    agent: &str,
    node_id: &str,
    tool: &str,
    cmd: &str,
    reason: &str,
) -> JsonRpcResp {
    let Ok(Some(node)) = store.get_node(node_id) else {
        return JsonRpcResp::ok(
            id,
            tool_text(format!("cannot queue approval: node '{node_id}' is not registered"), true),
        );
    };
    let target_fp = node.target_fingerprint();
    match store.create_approval(agent, node_id, &target_fp, tool, cmd, reason) {
        Ok(apr) => {
            let msg = json!({
                "status": "PENDING_APPROVAL",
                "approval_id": apr.id,
                "node": apr.node,
                "node_target": apr.node_target,
                "command": apr.cmd,
                "message": "Queued in KOMA UI (AI -> APPROVALS). Bound to target host fingerprint; human approval required."
            });
            JsonRpcResp::ok(id, tool_text(serde_json::to_string_pretty(&msg).unwrap_or_default(), false))
        }
        Err(e) => JsonRpcResp::err(id, -32603, format!("failed to queue approval: {e}")),
    }
}

pub async fn run_stdio_server(store: Arc<Store>) -> anyhow::Result<()> {
    if let Ok(env_tok) = std::env::var("KOMA_TOKEN") {
        let trimmed = env_tok.trim();
        if !trimmed.is_empty() {
            let expected = store.get_ai_config()?.token;
            if trimmed != expected {
                anyhow::bail!("KOMA_TOKEN does not match active KOMA MCP token");
            }
        }
    }

    let stdin = tokio::io::stdin();
    let mut stdout = tokio::io::stdout();
    let mut reader = BufReader::new(stdin).lines();

    while let Some(line) = reader.next_line().await? {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let maybe_resp = match serde_json::from_str::<JsonRpcReq>(trimmed) {
            Ok(req) => handle_rpc(&store, req, "mcp-stdio").await,
            Err(e) => Some(JsonRpcResp::err(None, -32700, format!("parse error: {e}"))),
        };
        if let Some(resp) = maybe_resp {
            let out = serde_json::to_string(&resp)?;
            stdout.write_all(out.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::CreateNodeReq;

    #[tokio::test]
    async fn mcp_read_only_blocks_l1_and_approve_writes_queues_l1_and_ignores_notifications() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_node(CreateNodeReq {
                id: "hk-01".into(),
                host: "47.92.118.42".into(),
                port: 22,
                user: "rootless".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: "debian-12".into(),
                overwrite: true,
            })
            .unwrap();

        // Notification produces None (no response)
        let notif = handle_rpc(
            &store,
            JsonRpcReq {
                jsonrpc: Some("2.0".into()),
                id: None,
                method: "notifications/initialized".into(),
                params: json!({}),
            },
            "test-agent",
        )
        .await;
        assert!(notif.is_none());

        // L0 works in read_only
        store.set_ai_policy("read_only").unwrap();
        let res = handle_rpc(
            &store,
            JsonRpcReq {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(1)),
                method: "tools/call".into(),
                params: json!({ "name": "koma_list_nodes", "arguments": {} }),
            },
            "test-agent",
        )
        .await
        .unwrap();
        assert!(res.error.is_none());
        assert_eq!(res.result.as_ref().unwrap()["isError"], json!(false));

        // L1 blocked in read_only
        let blocked = handle_rpc(
            &store,
            JsonRpcReq {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(2)),
                method: "tools/call".into(),
                params: json!({
                    "name": "koma_firewall_ban",
                    "arguments": { "node": "hk-01", "ip": "209.141.58.12" }
                }),
            },
            "test-agent",
        )
        .await
        .unwrap();
        assert_eq!(blocked.result.as_ref().unwrap()["isError"], json!(true));
        assert_eq!(store.list_pending_approvals().unwrap().len(), 0);

        // Switch to approve_writes -> L1 gets queued cleanly with target fingerprint!
        store.set_ai_policy("approve_writes").unwrap();
        let queued = handle_rpc(
            &store,
            JsonRpcReq {
                jsonrpc: Some("2.0".into()),
                id: Some(json!(3)),
                method: "tools/call".into(),
                params: json!({
                    "name": "koma_firewall_ban",
                    "arguments": { "node": "hk-01", "ip": "209.141.58.12" }
                }),
            },
            "test-agent",
        )
        .await
        .unwrap();
        assert_eq!(queued.result.as_ref().unwrap()["isError"], json!(false));
        let pending = store.list_pending_approvals().unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].node_target, "rootless@47.92.118.42:22");
        assert_eq!(pending[0].cmd, "sudo ufw insert 1 deny from 209.141.58.12");
    }
}
