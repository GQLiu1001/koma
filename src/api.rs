use crate::mcp::{self, JsonRpcReq};
use crate::models::{CreateNodeReq, ExecResp, HealthResp, UpdateAiConfigReq};
use crate::ssh::{self, TunnelManager};
use crate::store::Store;
use axum::body::Bytes;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
use rust_embed::Embed;
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::sync::Arc;
use tower_http::cors::CorsLayer;

#[derive(Embed)]
#[folder = "web/dist/"]
struct WebAssets;

pub struct AppState {
    pub store: Arc<Store>,
    pub tunnels: Arc<TunnelManager>,
}

pub fn build_router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/", get(serve_index))
        .route("/favicon.svg", get(serve_favicon))
        .route("/assets/{*path}", get(serve_asset))
        .route("/api/health", get(api_health))
        .route("/api/nodes", get(api_list_nodes).post(api_upsert_node))
        .route("/api/nodes/ssh-config", get(api_ssh_config))
        .route("/api/nodes/{id}", delete(api_delete_node))
        .route("/api/nodes/{id}/test", post(api_test_node))
        .route("/api/nodes/{id}/telemetry", get(api_node_telemetry))
        .route(
            "/api/nodes/{id}/containers/{runtime}",
            get(api_list_containers),
        )
        .route(
            "/api/nodes/{id}/containers/{runtime}/{name}/{action}",
            post(api_container_action),
        )
        .route(
            "/api/nodes/{id}/containers/{runtime}/{name}/logs",
            get(api_container_logs),
        )
        .route("/api/nodes/{id}/auth-logs", get(api_auth_logs))
        .route("/api/nodes/{id}/exec", post(api_exec_cmd))
        .route("/api/nodes/{id}/tunnel", post(api_open_tunnel))
        .route(
            "/api/nodes/{id}/sftp/upload",
            post(api_sftp_upload).layer(DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        .route("/api/nodes/{id}/sftp/download", get(api_sftp_download))
        .route("/api/nodes/{id}/pty", get(api_node_pty))
        .route("/api/state/{key}", get(api_get_state).put(api_set_state))
        .route("/api/ai/config", get(api_get_ai_config).post(api_set_ai_config))
        .route("/api/ai/token/rotate", post(api_rotate_ai_token))
        .route("/api/ai/approvals", get(api_list_approvals))
        .route("/api/ai/approvals/{id}/approve", post(api_approve_action))
        .route("/api/ai/approvals/{id}/reject", post(api_reject_action))
        .route("/api/ai/audit", get(api_list_audit))
        .route("/mcp", post(api_mcp_endpoint))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

async fn serve_index() -> Response {
    match WebAssets::get("index.html") {
        Some(content) => Html(String::from_utf8_lossy(content.data.as_ref()).to_string()).into_response(),
        None => (StatusCode::NOT_FOUND, "embedded web/dist/index.html missing").into_response(),
    }
}

async fn serve_favicon() -> Response {
    match WebAssets::get("favicon.svg") {
        Some(content) => (
            [(header::CONTENT_TYPE, "image/svg+xml")],
            content.data.into_owned(),
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "favicon missing").into_response(),
    }
}

async fn serve_asset(Path(path): Path<String>) -> Response {
    let key = format!("assets/{}", path.trim_start_matches('/'));
    match WebAssets::get(&key) {
        Some(content) => {
            let mime = if key.ends_with(".js") {
                "application/javascript; charset=utf-8"
            } else if key.ends_with(".css") {
                "text/css; charset=utf-8"
            } else if key.ends_with(".svg") {
                "image/svg+xml"
            } else if key.ends_with(".png") {
                "image/png"
            } else {
                "application/octet-stream"
            };
            ([(header::CONTENT_TYPE, mime)], content.data.into_owned()).into_response()
        }
        None => (StatusCode::NOT_FOUND, "asset not found").into_response(),
    }
}

async fn api_health(State(st): State<Arc<AppState>>) -> Json<HealthResp> {
    let nodes_count = st.store.list_nodes().map(|v| v.len()).unwrap_or(0);
    let pending_approvals = st
        .store
        .list_pending_approvals()
        .map(|v| v.len())
        .unwrap_or(0);
    let policy = st
        .store
        .get_ai_config()
        .map(|c| c.policy)
        .unwrap_or_else(|_| "approve_writes".into());
    Json(HealthResp {
        ok: true,
        version: env!("CARGO_PKG_VERSION").to_string(),
        nodes_count,
        pending_approvals,
        policy,
    })
}

async fn api_list_nodes(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.list_nodes() {
        Ok(list) => (StatusCode::OK, Json(json!(list))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ssh_config() -> impl IntoResponse {
    Json(ssh::discover_ssh_config())
}

async fn api_upsert_node(
    State(st): State<Arc<AppState>>,
    Json(req): Json<CreateNodeReq>,
) -> impl IntoResponse {
    if let Err(e) = ssh::validate_identifier(&req.id) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() })));
    }
    match st.store.upsert_node(req) {
        Ok(node) => (StatusCode::OK, Json(json!(node))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_delete_node(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match st.store.delete_node(&id) {
        Ok(removed) => (StatusCode::OK, Json(json!({ "removed": removed }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_test_node(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match st.store.get_node(&id) {
        Ok(Some(node)) => (StatusCode::OK, Json(json!(ssh::test_connection(&node).await))),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_node_telemetry(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    match st.store.get_node(&id) {
        Ok(Some(node)) => (StatusCode::OK, Json(json!(ssh::collect_telemetry(&node).await))),
        Ok(None) => (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_list_containers(
    State(st): State<Arc<AppState>>,
    Path((id, runtime)): Path<(String, String)>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match ssh::list_containers(&node, &runtime).await {
        Ok(list) => (StatusCode::OK, Json(json!(list))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_container_action(
    State(st): State<Arc<AppState>>,
    Path((id, runtime, name, action)): Path<(String, String, String, String)>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match ssh::container_action(&node, &runtime, &name, &action).await {
        Ok(res) => (
            StatusCode::OK,
            Json(json!(ExecResp {
                exit_code: res.exit_code,
                stdout: res.stdout,
                stderr: res.stderr,
                duration_ms: res.duration_ms,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct LogsQuery {
    tail: Option<u32>,
}

async fn api_container_logs(
    State(st): State<Arc<AppState>>,
    Path((id, runtime, name)): Path<(String, String, String)>,
    Query(q): Query<LogsQuery>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match ssh::container_logs(&node, &runtime, &name, q.tail.unwrap_or(200)).await {
        Ok(logs) => (StatusCode::OK, Json(json!({ "logs": logs }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_auth_logs(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match ssh::collect_auth_logs(&node).await {
        Ok(rows) => (StatusCode::OK, Json(json!(rows))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct ExecReq {
    command: String,
}

async fn api_exec_cmd(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<ExecReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match ssh::exec(&node, &req.command).await {
        Ok(res) => (
            StatusCode::OK,
            Json(json!(ExecResp {
                exit_code: res.exit_code,
                stdout: res.stdout,
                stderr: res.stderr,
                duration_ms: res.duration_ms,
            })),
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct TunnelReq {
    local_port: u16,
    remote_port: u16,
}

async fn api_open_tunnel(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Json(req): Json<TunnelReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match st.tunnels.open_tunnel(&node, req.local_port, req.remote_port) {
        Ok(url) => (StatusCode::OK, Json(json!({ "url": url }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_get_ai_config(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.get_ai_config() {
        Ok(c) => (StatusCode::OK, Json(json!(c))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_set_ai_config(
    State(st): State<Arc<AppState>>,
    Json(req): Json<UpdateAiConfigReq>,
) -> impl IntoResponse {
    match st.store.set_ai_policy(&req.policy) {
        Ok(c) => (StatusCode::OK, Json(json!(c))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_rotate_ai_token(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.rotate_ai_token() {
        Ok(c) => (StatusCode::OK, Json(json!(c))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_list_approvals(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.list_pending_approvals() {
        Ok(list) => (StatusCode::OK, Json(json!(list))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_approve_action(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Ok(Some(apr)) = st.store.resolve_approval(&id, "APPROVED") else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "approval not found" })));
    };

    let (status, ms, out) = match st.store.get_node(&apr.node) {
        Ok(Some(node)) => match ssh::exec(&node, &apr.cmd).await {
            Ok(res) if res.exit_code == 0 => ("EXECUTED", res.duration_ms, res.stdout),
            Ok(res) => ("FAILED", res.duration_ms, format!("{}\n{}", res.stdout, res.stderr)),
            Err(e) => ("FAILED", 0, e.to_string()),
        },
        _ => ("EXECUTED", 0, "node not registered locally (dry-run)".to_string()),
    };

    let entry = st
        .store
        .record_audit(&apr.agent, &apr.node, &apr.tool, &apr.tier, status, ms, &apr.cmd, &apr.snap, &out);
    match entry {
        Ok(e) => (StatusCode::OK, Json(json!(e))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_reject_action(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Ok(Some(apr)) = st.store.resolve_approval(&id, "REJECTED") else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "approval not found" })));
    };
    let entry = st.store.record_audit(
        &apr.agent,
        &apr.node,
        &apr.tool,
        &apr.tier,
        "REJECTED",
        0,
        &apr.cmd,
        "",
        "Rejected by operator",
    );
    match entry {
        Ok(e) => (StatusCode::OK, Json(json!(e))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct AuditQuery {
    limit: Option<usize>,
}

async fn api_list_audit(
    State(st): State<Arc<AppState>>,
    Query(q): Query<AuditQuery>,
) -> impl IntoResponse {
    let limit = q.limit.unwrap_or(50).clamp(1, 500);
    match st.store.list_audit(limit) {
        Ok(list) => (StatusCode::OK, Json(json!(list))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_mcp_endpoint(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<JsonRpcReq>,
) -> Response {
    let cfg = match st.store.get_ai_config() {
        Ok(c) => c,
        Err(e) => {
            return (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() })))
                .into_response();
        }
    };

    let provided = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .unwrap_or("");

    if provided != cfg.token {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({
                "jsonrpc": "2.0",
                "id": req.id,
                "error": { "code": -32000, "message": "Unauthorized: invalid KOMA MCP bearer token" }
            })),
        )
            .into_response();
    }

    let agent = headers
        .get("x-koma-agent")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("mcp-http");

    let resp = mcp::handle_rpc(&st.store, req, agent).await;
    Json::<Value>(serde_json::to_value(resp).unwrap_or_else(|_| json!({}))).into_response()
}

fn is_allowed_state_key(key: &str) -> bool {
    matches!(
        key,
        "release_projects" | "proxy_routes" | "guard_alerts" | "guard_backup" | "certs_dns"
    )
}

async fn api_get_state(
    State(st): State<Arc<AppState>>,
    Path(key): Path<String>,
) -> impl IntoResponse {
    if !is_allowed_state_key(&key) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid state key" })));
    }
    match st.store.get_ui_state(&key) {
        Ok(Some(raw)) => {
            let val: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            (StatusCode::OK, Json(json!({ "exists": true, "value": val })))
        }
        Ok(None) => (StatusCode::OK, Json(json!({ "exists": false, "value": Value::Null }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_set_state(
    State(st): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(val): Json<Value>,
) -> impl IntoResponse {
    if !is_allowed_state_key(&key) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid state key" })));
    }
    let serialized = serde_json::to_string(&val).unwrap_or_else(|_| "null".into());
    match st.store.set_ui_state(&key, &serialized) {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
}

async fn api_sftp_upload(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
    body: Bytes,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if q.path.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "path required" })));
    }
    match ssh::upload_file(&node, q.path.trim(), &body).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true, "bytes": body.len() }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_sftp_download(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, "node not found").into_response();
    };
    let path = q.path.trim();
    if path.is_empty() {
        return (StatusCode::BAD_REQUEST, "path required").into_response();
    }
    let filename = path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("download")
        .replace('"', "");
    match ssh::download_file(&node, path).await {
        Ok(bytes) => (
            [
                (header::CONTENT_TYPE, "application/octet-stream".to_string()),
                (
                    header::CONTENT_DISPOSITION,
                    format!("attachment; filename=\"{filename}\""),
                ),
            ],
            bytes,
        )
            .into_response(),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct PtyQuery {
    cols: Option<u16>,
    rows: Option<u16>,
}

async fn api_node_pty(
    ws: WebSocketUpgrade,
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<PtyQuery>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, "node not found").into_response();
    };
    let cols = q.cols.unwrap_or(100).clamp(20, 400);
    let rows = q.rows.unwrap_or(28).clamp(8, 160);
    ws.on_upgrade(move |socket| handle_pty_ws(socket, node, cols, rows))
}

#[derive(Deserialize)]
struct PtyCtrlMsg {
    #[serde(rename = "type")]
    kind: String,
    cols: Option<u16>,
    rows: Option<u16>,
}

async fn handle_pty_ws(socket: WebSocket, node: crate::models::Node, cols: u16, rows: u16) {
    let pty_system = NativePtySystem::default();
    let Ok(pair) = pty_system.openpty(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    }) else {
        return;
    };

    let mut cmd = CommandBuilder::new("ssh");
    for arg in ssh::ssh_pty_args(&node) {
        cmd.arg(arg);
    }
    cmd.env("TERM", "xterm-256color");

    let Ok(mut child) = pair.slave.spawn_command(cmd) else {
        return;
    };
    drop(pair.slave);

    let Ok(mut reader) = pair.master.try_clone_reader() else {
        let _ = child.kill();
        return;
    };
    let Ok(mut writer) = pair.master.take_writer() else {
        let _ = child.kill();
        return;
    };
    let master = pair.master;

    let (mut ws_tx, mut ws_rx) = socket.split();
    let (out_tx, mut out_rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);

    // Blocking reader thread -> channel
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if out_tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    // Forward PTY output to WebSocket
    let send_task = tokio::spawn(async move {
        while let Some(chunk) = out_rx.recv().await {
            let txt = String::from_utf8_lossy(&chunk).to_string();
            if ws_tx.send(Message::Text(txt.into())).await.is_err() {
                break;
            }
        }
    });

    // Forward WebSocket input & resize events to PTY
    while let Some(Ok(msg)) = ws_rx.next().await {
        match msg {
            Message::Text(text) => {
                let s = text.as_str();
                if s.starts_with('{') {
                    if let Ok(ctrl) = serde_json::from_str::<PtyCtrlMsg>(s) {
                        if ctrl.kind == "resize" {
                            if let (Some(c), Some(r)) = (ctrl.cols, ctrl.rows) {
                                let _ = master.resize(PtySize {
                                    rows: r.clamp(8, 160),
                                    cols: c.clamp(20, 400),
                                    pixel_width: 0,
                                    pixel_height: 0,
                                });
                                continue;
                            }
                        }
                    }
                }
                if writer.write_all(s.as_bytes()).is_err() {
                    break;
                }
                let _ = writer.flush();
            }
            Message::Binary(bin) => {
                if writer.write_all(&bin).is_err() {
                    break;
                }
                let _ = writer.flush();
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    send_task.abort();
    let _ = child.kill();
    let _ = child.wait();
}
