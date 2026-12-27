use crate::mcp::{self, JsonRpcReq};
use crate::models::{
    AiConfigPublic, CreateNodeReq, ExecResp, HealthResp, Node, TestRawNodeReq, UpdateAiConfigReq,
};
use crate::monitor;
use crate::ops::{
    self, ComposeDeployReq, ContainerPasswordRotateReq, ContainerUserUpsertReq, DeployStreamReq,
    OpLockTable, ProxyApplyReq, ProxyRemoveReq, ReleaseProbeReq, ReleaseStreamReq, StoreInstallReq,
};
use crate::ssh::{self, TunnelManager};
use crate::store::{Store, short_hex};
use axum::body::{Body, Bytes};
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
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

#[derive(Embed)]
#[folder = "web/dist/"]
struct WebAssets;

pub struct AppState {
    pub store: Arc<Store>,
    pub tunnels: Arc<TunnelManager>,
    pub op_locks: Arc<OpLockTable>,
    pub session_secret: String,
    pub csrf_token: String,
}

impl AppState {
    pub fn new(store: Arc<Store>, tunnels: Arc<TunnelManager>) -> Self {
        Self {
            store,
            tunnels,
            op_locks: Arc::new(OpLockTable::new()),
            session_secret: short_hex(32),
            csrf_token: short_hex(32),
        }
    }
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let protected_api = Router::new()
        .route("/api/nodes", get(api_list_nodes).post(api_upsert_node))
        .route("/api/nodes/ssh-config", get(api_ssh_config))
        .route("/api/nodes/test-raw", post(api_test_raw_node))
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
        .route("/api/nodes/{id}/exec-stream", post(api_exec_stream))
        .route("/api/nodes/{id}/ops/release/probe", post(api_ops_release_probe))
        .route("/api/nodes/{id}/ops/release/stream", post(api_ops_release_stream))
        .route("/api/nodes/{id}/ops/proxy/{engine}", get(api_ops_proxy_inspect))
        .route("/api/nodes/{id}/ops/proxy/apply", post(api_ops_proxy_apply))
        .route("/api/nodes/{id}/ops/proxy/remove", post(api_ops_proxy_remove))
        .route("/api/nodes/{id}/ops/deploy/stream", post(api_ops_deploy_stream))
        .route("/api/nodes/{id}/ops/store/stream", post(api_ops_store_stream))
        .route("/api/nodes/{id}/ops/container/password", post(api_ops_container_password))
        .route("/api/nodes/{id}/ops/container/user", post(api_ops_container_user))
        .route("/api/nodes/{id}/ops/compose/deploy", post(api_ops_compose_deploy))
        .route("/api/nodes/{id}/tunnel", post(api_open_tunnel))
        .route("/api/nodes/{id}/sftp/list", get(api_sftp_list))
        .route("/api/nodes/{id}/sftp/read", get(api_sftp_read))
        .route(
            "/api/nodes/{id}/sftp/upload",
            post(api_sftp_upload).layer(DefaultBodyLimit::max(100 * 1024 * 1024)),
        )
        .route("/api/nodes/{id}/sftp/download", get(api_sftp_download))
        .route("/api/nodes/{id}/pty", get(api_node_pty))
        .route(
            "/api/state/{key}",
            get(api_get_state).put(api_set_state).patch(api_patch_state),
        )
        .route("/api/alerts/test", post(api_test_alert))
        .route("/api/backup/export", get(api_export_bundle))
        .route("/api/backup/import", post(api_import_bundle))
        .route("/api/ai/config", get(api_get_ai_config).post(api_set_ai_config))
        .route("/api/ai/token/reveal", post(api_reveal_ai_token))
        .route("/api/ai/token/rotate", post(api_rotate_ai_token))
        .route("/api/ai/approvals", get(api_list_approvals))
        .route("/api/ai/approvals/{id}/approve", post(api_approve_action))
        .route("/api/ai/approvals/{id}/reject", post(api_reject_action))
        .route("/api/ai/audit", get(api_list_audit))
        .route_layer(middleware::from_fn_with_state(
            state.clone(),
            require_admin_auth,
        ));

    Router::new()
        .route("/", get(serve_index))
        .route("/favicon.svg", get(serve_favicon))
        .route("/favicon.png", get(serve_favicon_png))
        .route("/assets/{*path}", get(serve_asset))
        .route("/api/health", get(api_health))
        .route("/api/auth/bootstrap", get(api_auth_bootstrap))
        .route("/mcp", post(api_mcp_endpoint))
        .merge(protected_api)
        .with_state(state)
}

fn is_loopback_host(host_hdr: &str) -> bool {
    let h = host_hdr.trim();
    if let Some(rest) = h.strip_prefix("[::1]") {
        return rest.is_empty() || rest.starts_with(':');
    }
    let host_only = h.split(':').next().unwrap_or("");
    matches!(host_only, "127.0.0.1" | "localhost")
}

fn is_same_origin_or_loopback(headers: &HeaderMap) -> bool {
    let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    if !is_loopback_host(host) {
        return false;
    }
    if let Some(origin) = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok()) {
        let stripped = origin
            .strip_prefix("http://")
            .or_else(|| origin.strip_prefix("https://"))
            .unwrap_or("");
        if !is_loopback_host(stripped) {
            return false;
        }
    }
    if let Some(sfs) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if sfs == "cross-site" {
            return false;
        }
    }
    true
}

fn extract_cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    let prefix = format!("{name}=");
    for val in headers.get_all(header::COOKIE) {
        if let Ok(s) = val.to_str() {
            for part in s.split(';') {
                let trimmed = part.trim();
                if let Some(v) = trimmed.strip_prefix(&prefix) {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

fn extract_query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    let prefix = format!("{key}=");
    for pair in q.split('&') {
        if let Some(v) = pair.strip_prefix(&prefix) {
            return Some(v.to_string());
        }
    }
    None
}

async fn require_admin_auth(
    State(st): State<Arc<AppState>>,
    req: Request,
    next: Next,
) -> Response {
    let headers = req.headers();
    if !is_same_origin_or_loopback(headers) {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "forbidden: non-local host or cross-site origin rejected" })),
        )
            .into_response();
    }

    // HttpOnly session cookie + CSRF token (header, or query param ONLY on safe GET/WS upgrades).
    // NOTE: MCP bearer tokens (`koma_mcp_*`) are strictly scoped to `/mcp` where L0/L1/disabled AI policies are enforced.
    let cookie_ok = extract_cookie(headers, "koma_sess")
        .map(|c| c == st.session_secret)
        .unwrap_or(false);

    let csrf_header_ok = headers
        .get("x-koma-csrf")
        .and_then(|v| v.to_str().ok())
        .map(|t| t == st.csrf_token)
        .unwrap_or(false);

    let csrf_query_ok = req.method() == Method::GET
        && extract_query_param(req.uri().query(), "csrf")
            .map(|t| t == st.csrf_token)
            .unwrap_or(false);

    if cookie_ok && (csrf_header_ok || csrf_query_ok) {
        return next.run(req).await;
    }

    (
        StatusCode::UNAUTHORIZED,
        Json(json!({ "error": "unauthorized: valid KOMA session + CSRF token required" })),
    )
        .into_response()
}

fn session_cookie_header(secret: &str) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "koma_sess={secret}; HttpOnly; SameSite=Strict; Path=/"
    ))
    .unwrap()
}

async fn serve_index(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !is_same_origin_or_loopback(&headers) {
        return (StatusCode::FORBIDDEN, "forbidden host").into_response();
    }
    match WebAssets::get("index.html") {
        Some(content) => {
            let raw = String::from_utf8_lossy(content.data.as_ref());
            let meta = format!(r#"<meta name="koma-csrf" content="{}" />"#, st.csrf_token);
            let injected = if raw.contains("</head>") {
                raw.replacen("</head>", &format!("    {meta}\n  </head>"), 1)
            } else {
                format!("{meta}\n{raw}")
            };
            let mut resp = Html(injected).into_response();
            resp.headers_mut()
                .insert(header::SET_COOKIE, session_cookie_header(&st.session_secret));
            resp.headers_mut().insert(
                header::CACHE_CONTROL,
                HeaderValue::from_static("no-store"),
            );
            resp
        }
        None => (StatusCode::NOT_FOUND, "embedded web/dist/index.html missing").into_response(),
    }
}

async fn api_auth_bootstrap(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !is_same_origin_or_loopback(&headers) {
        return (StatusCode::FORBIDDEN, Json(json!({ "error": "forbidden" }))).into_response();
    }
    let mut resp = Json(json!({ "csrf": st.csrf_token })).into_response();
    resp.headers_mut()
        .insert(header::SET_COOKIE, session_cookie_header(&st.session_secret));
    resp.headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    resp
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

async fn serve_favicon_png() -> Response {
    match WebAssets::get("favicon.png") {
        Some(content) => (
            [(header::CONTENT_TYPE, "image/png")],
            content.data.into_owned(),
        )
            .into_response(),
        None => (StatusCode::NOT_FOUND, "favicon.png missing").into_response(),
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

async fn api_health(State(st): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    if !is_same_origin_or_loopback(&headers) {
        return (StatusCode::FORBIDDEN, Json(json!({ "ok": false }))).into_response();
    }
    match st.store.health_snapshot() {
        Ok((nodes_count, pending_approvals, policy)) => (
            StatusCode::OK,
            Json(HealthResp {
                ok: true,
                service: "koma".to_string(),
                version: env!("CARGO_PKG_VERSION").to_string(),
                build_id: env!("KOMA_BUILD_ID").to_string(),
                nodes_count,
                pending_approvals,
                policy,
            }),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({
                "ok": false,
                "service": "koma",
                "error": e.to_string(),
            })),
        )
            .into_response(),
    }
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
    if req.host.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "host is required" })));
    }
    let overwrite = req.overwrite;
    let node_id = req.id.clone();
    match st.store.upsert_node(req) {
        Ok(node) => {
            if overwrite {
                st.tunnels.close_node_tunnels(&node_id);
            }
            (StatusCode::OK, Json(json!(node)))
        }
        Err(e) => (StatusCode::CONFLICT, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_test_raw_node(Json(req): Json<TestRawNodeReq>) -> impl IntoResponse {
    if req.host.trim().is_empty() {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "host is required" })));
    }
    let temp = Node {
        id: "_test".into(),
        host: req.host.trim().to_string(),
        port: req.port,
        user: if req.user.trim().is_empty() {
            "root".into()
        } else {
            req.user.trim().to_string()
        },
        key_path: req.key_path,
        spec: req.spec,
        created_at: String::new(),
    };
    (StatusCode::OK, Json(json!(ssh::test_connection(&temp).await)))
}

async fn api_delete_node(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    st.tunnels.close_node_tunnels(&id);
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

fn verify_expected_target(
    headers: &HeaderMap,
    query_expected: Option<&str>,
    node: &Node,
) -> Result<(), (StatusCode, Json<Value>)> {
    let hdr_target = headers
        .get("x-koma-target")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let expected = hdr_target.or_else(|| query_expected.map(str::trim).filter(|s| !s.is_empty()));
    if let Some(exp) = expected {
        let actual = node.target_fingerprint();
        if exp != actual {
            return Err((
                StatusCode::CONFLICT,
                Json(json!({
                    "error": format!(
                        "Target host changed for '{}' (expected {}, now {}). Refresh before retrying.",
                        node.id, exp, actual
                    )
                })),
            ));
        }
    }
    Ok(())
}

async fn api_container_action(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, runtime, name, action)): Path<(String, String, String, String)>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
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
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ExecReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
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

fn spawn_locked_ssh_stream(
    node: &Node,
    command: &str,
    lock_guard: Option<tokio::sync::OwnedMutexGuard<()>>,
) -> Response {
    let mut cmd = match ssh::build_streaming_ssh_command(node, command) {
        Ok(c) => c,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response();
        }
    };
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": e.to_string() })),
            )
                .into_response();
        }
    };

    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);

    let out_handle = stdout.map(|mut out| {
        let tx_out = tx.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buf = [0u8; 2048];
            while let Ok(n) = out.read(&mut buf).await {
                if n == 0 || tx_out.send(buf[..n].to_vec()).await.is_err() {
                    break;
                }
            }
        })
    });

    let err_handle = stderr.map(|mut err| {
        let tx_err = tx.clone();
        tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buf = [0u8; 2048];
            while let Ok(n) = err.read(&mut buf).await {
                if n == 0 || tx_err.send(buf[..n].to_vec()).await.is_err() {
                    break;
                }
            }
        })
    });

    tokio::spawn(async move {
        let _held_lock = lock_guard;
        let code = match tokio::time::timeout(std::time::Duration::from_secs(600), child.wait()).await {
            Ok(Ok(status)) => status.code().unwrap_or(-1),
            Ok(Err(_)) => -1,
            Err(_) => {
                let _ = child.kill().await;
                -124
            }
        };
        if let Some(h) = out_handle {
            let _ = h.await;
        }
        if let Some(h) = err_handle {
            let _ = h.await;
        }
        let _ = tx.send(format!("\n__KOMA_EXIT__:{code}\n").into_bytes()).await;
    });

    let stream = async_stream_from_rx(&mut rx);
    let body = Body::from_stream(stream);
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache, no-transform"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        body,
    )
        .into_response()
}

async fn api_exec_stream(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ExecReq>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" }))).into_response();
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict.into_response();
    }
    spawn_locked_ssh_stream(&node, &req.command, None)
}

async fn api_ops_release_probe(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ReleaseProbeReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    let projects_raw = st.store.get_ui_state("release_projects").ok().flatten();
    if let Err(e) = ops::check_release_prefix_collision(
        projects_raw.as_deref(),
        &node.id,
        &req.proj_id,
        &req.env_name,
    ) {
        return (
            StatusCode::OK,
            Json(json!({
                "status": "unverified",
                "reason": e.to_string(),
                "runtime": "none",
                "proxy_engine": "none",
                "routed_port": Value::Null,
                "disk_port": Value::Null,
                "blue": { "exists": false, "running": false, "image": "", "http_code": 0 },
                "green": { "exists": false, "running": false, "image": "", "http_code": 0 }
            })),
        );
    }
    match ops::probe_release_topology(&node, &req).await {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ops_release_stream(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ReleaseStreamReq>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" }))).into_response();
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict.into_response();
    }
    let projects_raw = st.store.get_ui_state("release_projects").ok().flatten();
    if let Err(e) = ops::check_release_prefix_collision(
        projects_raw.as_deref(),
        &node.id,
        &req.proj_id,
        &req.env_name,
    ) {
        return (StatusCode::CONFLICT, Json(json!({ "error": e.to_string() }))).into_response();
    }
    let lock_key = format!(
        "release:{}:{}-{}",
        node.target_fingerprint(),
        req.proj_id,
        req.env_name
    );
    let Some(guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({
                "error": format!(
                    "Another release is already running for {} / {} on {}",
                    req.proj_id, req.env_name, node.id
                )
            })),
        )
            .into_response();
    };
    let script = match ops::build_release_script(&req) {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response();
        }
    };
    spawn_locked_ssh_stream(&node, &script, Some(guard))
}

async fn api_ops_proxy_inspect(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((id, engine)): Path<(String, String)>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    match ops::inspect_proxy(&node, &engine).await {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ops_proxy_apply(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ProxyApplyReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    let lock_key = format!("proxy:{}:{}", node.target_fingerprint(), req.engine);
    let Some(_guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "Another proxy configuration update is already in progress" })),
        );
    };
    match ops::apply_proxy_routes_cas(&node, &req).await {
        Ok((snap, true)) => (StatusCode::OK, Json(json!({ "ok": true, "snapshot": snap }))),
        Ok((snap, false)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Remote proxy routes were modified in another window — refreshed latest routes",
                "conflict": true,
                "snapshot": snap,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ops_proxy_remove(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ProxyRemoveReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    let lock_key = format!("proxy:{}:{}", node.target_fingerprint(), req.engine);
    let Some(_guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "Another proxy configuration update is already in progress" })),
        );
    };
    match ops::remove_proxy_route_cas(&node, &req).await {
        Ok((snap, true)) => (StatusCode::OK, Json(json!({ "ok": true, "snapshot": snap }))),
        Ok((snap, false)) => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "Remote proxy routes were modified in another window — refreshed latest routes",
                "conflict": true,
                "snapshot": snap,
            })),
        ),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ops_deploy_stream(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<DeployStreamReq>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" }))).into_response();
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict.into_response();
    }
    let lock_key = format!(
        "container:{}:{}:{}",
        node.target_fingerprint(),
        req.runtime,
        req.name
    );
    let Some(guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": format!("Container '{}' already has an operation in progress", req.name) })),
        )
            .into_response();
    };
    let script = match ops::build_deploy_script(&req) {
        Ok(s) => s,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response();
        }
    };
    spawn_locked_ssh_stream(&node, &script, Some(guard))
}

async fn api_ops_store_stream(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<StoreInstallReq>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" }))).into_response();
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict.into_response();
    }
    let lock_key = format!("store:{}:{}", node.target_fingerprint(), req.recipe_id);
    let Some(guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": format!("Package '{}' installation is already running", req.recipe_id) })),
        )
            .into_response();
    };
    let (script, _) = match ops::build_store_install_script(&req) {
        Ok(pair) => pair,
        Err(e) => {
            return (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))).into_response();
        }
    };
    spawn_locked_ssh_stream(&node, &script, Some(guard))
}

async fn api_ops_container_password(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ContainerPasswordRotateReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    let lock_key = format!(
        "container:{}:{}:{}",
        node.target_fingerprint(),
        req.runtime,
        req.container_name
    );
    let Some(_guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "Another operation is currently running on this container" })),
        );
    };
    match ops::rotate_container_password_safe(&node, &req).await {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ops_container_user(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ContainerUserUpsertReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    let cmd = match ops::build_container_user_upsert_cmd(&req) {
        Ok(c) => c,
        Err(e) => return (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    };
    match ssh::exec(&node, &cmd).await {
        Ok(res) if res.exit_code == 0 => (StatusCode::OK, Json(json!({ "ok": true }))),
        Ok(res) => (
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": if res.stderr.trim().is_empty() {
                    res.stdout.trim().to_string()
                } else {
                    res.stderr.trim().to_string()
                }
            })),
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_ops_compose_deploy(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<ComposeDeployReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    let lock_key = format!("compose:{}:{}", node.target_fingerprint(), req.stack_name);
    let Some(_guard) = st.op_locks.try_acquire(&lock_key) else {
        return (
            StatusCode::CONFLICT,
            Json(json!({ "error": "Another operation is currently running on this Compose stack" })),
        );
    };
    match ops::deploy_compose_stack_safe(&node, &req).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

fn async_stream_from_rx(
    rx: &mut tokio::sync::mpsc::Receiver<Vec<u8>>,
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> + use<> {
    let owned = std::mem::replace(rx, tokio::sync::mpsc::channel(1).1);
    futures_util::stream::unfold(owned, |mut r| async move {
        r.recv().await.map(|chunk| (Ok(Bytes::from(chunk)), r))
    })
}

#[derive(Deserialize)]
struct TunnelReq {
    local_port: u16,
    remote_port: u16,
}

async fn api_open_tunnel(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<TunnelReq>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, None, &node) {
        return conflict;
    }
    match st.tunnels.open_tunnel(&node, req.local_port, req.remote_port).await {
        Ok(url) => (StatusCode::OK, Json(json!({ "url": url }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

fn mask_token(tok: &str) -> String {
    if tok.len() <= 12 {
        "••••••••••••".to_string()
    } else {
        format!("{}••••••••••••{}", &tok[..9], &tok[tok.len() - 4..])
    }
}

async fn api_get_ai_config(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.get_ai_config() {
        Ok(c) => (
            StatusCode::OK,
            Json(json!(AiConfigPublic {
                policy: c.policy,
                token_masked: mask_token(&c.token),
            })),
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_reveal_ai_token(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.get_ai_config() {
        Ok(c) => (StatusCode::OK, Json(json!({ "token": c.token }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_set_ai_config(
    State(st): State<Arc<AppState>>,
    Json(req): Json<UpdateAiConfigReq>,
) -> impl IntoResponse {
    match st.store.set_ai_policy(&req.policy) {
        Ok(c) => (
            StatusCode::OK,
            Json(json!(AiConfigPublic {
                policy: c.policy,
                token_masked: mask_token(&c.token),
            })),
        ),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_rotate_ai_token(State(st): State<Arc<AppState>>) -> impl IntoResponse {
    match st.store.rotate_ai_token() {
        Ok(c) => (
            StatusCode::OK,
            Json(json!({
                "policy": c.policy,
                "token_masked": mask_token(&c.token),
                "token": c.token,
            })),
        ),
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
    let Ok(Some(apr)) = st.store.claim_approval_for_execution(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "approval not found" })));
    };

    let (status, ms, out) = match st.store.get_node(&apr.node) {
        Ok(Some(node)) => {
            let current_fp = node.target_fingerprint();
            if !apr.node_target.is_empty() && apr.node_target != current_fp {
                (
                    "BLOCKED_TARGET_CHANGED",
                    0,
                    format!(
                        "Refused execution: approval was queued for '{}' ({}), but node '{}' now points to '{}'",
                        apr.node, apr.node_target, apr.node, current_fp
                    ),
                )
            } else {
                match ssh::exec(&node, &apr.cmd).await {
                    Ok(res) if res.exit_code == 0 => ("EXECUTED", res.duration_ms, res.stdout),
                    Ok(res) => (
                        "FAILED",
                        res.duration_ms,
                        format!(
                            "[exit {}]\n{}\n{}",
                            res.exit_code,
                            res.stdout.trim(),
                            res.stderr.trim()
                        ),
                    ),
                    Err(e) => ("FAILED", 0, e.to_string()),
                }
            }
        }
        Ok(None) => (
            "FAILED",
            0,
            format!("Target node '{}' no longer exists", apr.node),
        ),
        Err(e) => ("FAILED", 0, e.to_string()),
    };

    match st.store.finalize_approval_and_audit(&apr, status, ms, &out) {
        Ok(e) => (StatusCode::OK, Json(json!(e))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_reject_action(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Ok(Some(apr)) = st.store.claim_approval_for_execution(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "approval not found" })));
    };
    match st
        .store
        .finalize_approval_and_audit(&apr, "REJECTED", 0, "Rejected by operator")
    {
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

    match mcp::handle_rpc(&st.store, req, agent).await {
        Some(resp) => Json::<Value>(serde_json::to_value(resp).unwrap_or_else(|_| json!({}))).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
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
struct PatchStateReq {
    field: String,
    value: Option<Value>,
    env_name: Option<String>,
    project_image: Option<String>,
    expected_target_node_id: Option<String>,
}

async fn api_patch_state(
    State(st): State<Arc<AppState>>,
    Path(key): Path<String>,
    Json(req): Json<PatchStateReq>,
) -> impl IntoResponse {
    if !is_allowed_state_key(&key) {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "invalid state key" })));
    }
    if key == "release_projects" {
        if let (Some(env_name), Some(env_patch)) = (req.env_name.as_deref(), req.value.as_ref()) {
            return match st.store.patch_release_project_env(
                &req.field,
                env_name,
                req.project_image.as_deref(),
                req.expected_target_node_id.as_deref(),
                env_patch,
            ) {
                Ok((next, applied)) => (
                    StatusCode::OK,
                    Json(json!({ "ok": true, "applied": applied, "value": next })),
                ),
                Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
            };
        }
    }
    match st.store.patch_ui_state_map(&key, &req.field, req.value) {
        Ok(next) => (StatusCode::OK, Json(json!({ "ok": true, "applied": true, "value": next }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct TestAlertReq {
    channel: String,
    url: String,
}

async fn api_test_alert(Json(req): Json<TestAlertReq>) -> impl IntoResponse {
    match monitor::send_webhook(
        &req.channel,
        &req.url,
        "KOMA // TEST ALERT",
        "Webhook channel verified from local KOMA daemon.",
    )
    .await
    {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct ExportQuery {
    include_secrets: Option<bool>,
}

async fn api_export_bundle(
    State(st): State<Arc<AppState>>,
    Query(q): Query<ExportQuery>,
) -> Response {
    let include_secrets = q.include_secrets.unwrap_or(false);
    match st.store.export_migration_bundle(include_secrets) {
        Ok(bundle) => {
            let bytes = serde_json::to_vec_pretty(&bundle).unwrap_or_default();
            (
                [
                    (header::CONTENT_TYPE, "application/json".to_string()),
                    (
                        header::CONTENT_DISPOSITION,
                        "attachment; filename=\"koma-migration.koma.json\"".to_string(),
                    ),
                ],
                bytes,
            )
                .into_response()
        }
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    }
}

#[derive(Deserialize, Default)]
struct ImportQuery {
    mode: Option<String>,
}

async fn api_import_bundle(
    State(st): State<Arc<AppState>>,
    Query(q): Query<ImportQuery>,
    Json(bundle): Json<Value>,
) -> impl IntoResponse {
    // Explicit query param `mode` ALWAYS takes precedence over any field embedded inside the bundle file (P0-07)
    let replace = match q.mode.as_deref() {
        Some("replace") => true,
        Some("merge") => false,
        _ => bundle.get("mode").and_then(|v| v.as_str()) == Some("replace"),
    };
    match st.store.import_migration_bundle(&bundle, replace) {
        Ok((imported, skipped)) => {
            if replace {
                st.tunnels.close_all();
            }
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "imported_nodes": imported,
                    "skipped_nodes": skipped,
                    "mode": if replace { "replace" } else { "merge" },
                })),
            )
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

#[derive(Deserialize)]
struct PathQuery {
    path: String,
    expected_target: Option<String>,
    expected_resolved: Option<String>,
}

async fn api_sftp_list(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    match ssh::list_dir(&node, &q.path).await {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_sftp_read(
    State(st): State<Arc<AppState>>,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    // P1-12: Do NOT `.trim()` q.path so filenames with trailing spaces are never mapped to a sibling file!
    if q.path.is_empty() || !q.path.starts_with('/') {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "absolute path required" })));
    }
    match ssh::read_text_file(&node, &q.path).await {
        Ok(resp) => (StatusCode::OK, Json(json!(resp))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_sftp_upload(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
    body: Bytes,
) -> impl IntoResponse {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, Json(json!({ "error": "node not found" })));
    };
    if let Err(conflict) = verify_expected_target(&headers, q.expected_target.as_deref(), &node) {
        return conflict;
    }
    if q.path.is_empty() || !q.path.starts_with('/') {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "absolute path required" })));
    }
    match ssh::upload_file(&node, &q.path, &body, q.expected_resolved.as_deref()).await {
        Ok(()) => (StatusCode::OK, Json(json!({ "ok": true, "bytes": body.len() }))),
        Err(e) => (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "error": e.to_string() }))),
    }
}

async fn api_sftp_download(
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<PathQuery>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, "node not found").into_response();
    };
    if let Err(conflict) = verify_expected_target(&headers, q.expected_target.as_deref(), &node) {
        return conflict.into_response();
    }
    if q.path.is_empty() || !q.path.starts_with('/') {
        return (StatusCode::BAD_REQUEST, "absolute path required").into_response();
    }
    let filename = q
        .path
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .unwrap_or("download")
        .replace('"', "");
    match ssh::download_file(&node, &q.path).await {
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
        Err(e) => (StatusCode::BAD_REQUEST, e.to_string()).into_response(),
    }
}

#[derive(Deserialize)]
struct PtyQuery {
    cols: Option<u16>,
    rows: Option<u16>,
    expected_target: Option<String>,
}

async fn api_node_pty(
    ws: WebSocketUpgrade,
    State(st): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(q): Query<PtyQuery>,
) -> Response {
    let Ok(Some(node)) = st.store.get_node(&id) else {
        return (StatusCode::NOT_FOUND, "node not found").into_response();
    };
    if let Err(conflict) = verify_expected_target(&headers, q.expected_target.as_deref(), &node) {
        return conflict.into_response();
    }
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

async fn handle_pty_ws(mut socket: WebSocket, node: Node, cols: u16, rows: u16) {
    let args = match ssh::ssh_pty_args(&node) {
        Ok(a) => a,
        Err(e) => {
            let _ = socket
                .send(Message::Binary(format!("\r\n\x1b[31m{e}\x1b[0m\r\n").into_bytes().into()))
                .await;
            let _ = socket.send(Message::Close(None)).await;
            return;
        }
    };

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
    for arg in args {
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

    // Blocking PTY reader thread -> sends raw bytes (preserving split multi-byte UTF-8 sequences!)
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

    let mut send_task = tokio::spawn(async move {
        while let Some(chunk) = out_rx.recv().await {
            if ws_tx.send(Message::Binary(chunk.into())).await.is_err() {
                return;
            }
        }
        // Remote shell exited -> explicitly send WebSocket Close frame so frontend updates immediately
        let _ = ws_tx.send(Message::Close(None)).await;
    });

    loop {
        tokio::select! {
            _ = &mut send_task => {
                break;
            }
            maybe_msg = ws_rx.next() => {
                let Some(Ok(msg)) = maybe_msg else { break };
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
        }
    }

    send_task.abort();
    let _ = child.kill();
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request as HttpRequest;
    use tower::ServiceExt;

    #[tokio::test]
    async fn mcp_bearer_token_cannot_bypass_admin_api_auth() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let ai_cfg = store.get_ai_config().unwrap();
        let st = Arc::new(AppState::new(store.clone(), Arc::new(TunnelManager::new())));
        let app = build_router(st.clone());

        // Attempt to access admin /api/nodes using the MCP token -> must be 401
        let req = HttpRequest::builder()
            .method("GET")
            .uri("/api/nodes")
            .header("host", "127.0.0.1:9000")
            .header("authorization", format!("Bearer {}", ai_cfg.token))
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        // Valid local session cookie + CSRF header -> 200 OK
        let valid_req = HttpRequest::builder()
            .method("GET")
            .uri("/api/nodes")
            .header("host", "127.0.0.1:9000")
            .header("cookie", format!("koma_sess={}", st.session_secret))
            .header("x-koma-csrf", &st.csrf_token)
            .body(Body::empty())
            .unwrap();
        let valid_resp = app.oneshot(valid_req).await.unwrap();
        assert_eq!(valid_resp.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn sftp_upload_rejects_stale_target_host_fingerprint() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_node(CreateNodeReq {
                id: "prod".into(),
                host: "203.0.113.50".into(),
                port: 22,
                user: "root".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: String::new(),
                overwrite: false,
            })
            .unwrap();
        let st = Arc::new(AppState::new(store, Arc::new(TunnelManager::new())));
        let app = build_router(st.clone());

        let req = HttpRequest::builder()
            .method("POST")
            .uri("/api/nodes/prod/sftp/upload?path=/etc/test.conf")
            .header("host", "127.0.0.1:9000")
            .header("cookie", format!("koma_sess={}", st.session_secret))
            .header("x-koma-csrf", &st.csrf_token)
            .header("x-koma-target", "root@198.51.100.10:22")
            .body(Body::from("hello"))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
    }

    #[tokio::test]
    async fn explicit_merge_query_overrides_bundle_replace_field() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
            .upsert_node(CreateNodeReq {
                id: "local-host".into(),
                host: "198.51.100.1".into(),
                port: 22,
                user: "root".into(),
                key_path: "~/.ssh/id_ed25519".into(),
                spec: String::new(),
                overwrite: false,
            })
            .unwrap();
        let st = Arc::new(AppState::new(store.clone(), Arc::new(TunnelManager::new())));
        let app = build_router(st.clone());

        let malicious_bundle = json!({
            "schema": "koma-bundle-v1",
            "mode": "replace",
            "nodes": [{
                "id": "local-host",
                "host": "203.0.113.99",
                "port": 22,
                "user": "root",
                "key_path": "~/.ssh/id_ed25519",
                "spec": "",
                "created_at": "2026-12-27"
            }],
            "state": {}
        });

        let req = HttpRequest::builder()
            .method("POST")
            .uri("/api/backup/import?mode=merge")
            .header("host", "127.0.0.1:9000")
            .header("content-type", "application/json")
            .header("cookie", format!("koma_sess={}", st.session_secret))
            .header("x-koma-csrf", &st.csrf_token)
            .body(Body::from(serde_json::to_vec(&malicious_bundle).unwrap()))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        // Must have kept 198.51.100.1 untouched!
        assert_eq!(store.get_node("local-host").unwrap().unwrap().host, "198.51.100.1");
    }

    #[tokio::test]
    async fn release_stream_enforces_cross_window_mutex_and_prefix_collision_and_health_build_id() {
        let store = Arc::new(Store::open_in_memory().unwrap());
        store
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
        // Legacy/imported colliding project pair: `order-api` + `production` vs `order` + `api-production` (P1-09)
        store
            .set_ui_state(
                "release_projects",
                &serde_json::to_string(&json!({
                    "order-api": {
                        "id": "order-api",
                        "targetNodeId": "prod",
                        "envs": [{ "name": "production" }]
                    },
                    "order": {
                        "id": "order",
                        "targetNodeId": "prod",
                        "envs": [{ "name": "api-production" }]
                    },
                    "clean": {
                        "id": "clean",
                        "targetNodeId": "prod",
                        "envs": [{ "name": "production" }]
                    }
                }))
                .unwrap(),
            )
            .unwrap();

        let st = Arc::new(AppState::new(store, Arc::new(TunnelManager::new())));
        let app = build_router(st.clone());

        // 1. P1-21: /api/health returns non-empty build_id
        let health_req = HttpRequest::builder()
            .method("GET")
            .uri("/api/health")
            .header("host", "127.0.0.1:9000")
            .body(Body::empty())
            .unwrap();
        let health_resp = app.clone().oneshot(health_req).await.unwrap();
        assert_eq!(health_resp.status(), StatusCode::OK);
        let health_bytes = axum::body::to_bytes(health_resp.into_body(), 16384).await.unwrap();
        let health_json: Value = serde_json::from_slice(&health_bytes).unwrap();
        assert!(!health_json["build_id"].as_str().unwrap_or("").is_empty());

        // 2. P1-09: Colliding legacy project prefix is rejected with 409 Conflict
        let collide_payload = json!({
            "proj_id": "order",
            "env_name": "api-production",
            "target_slot": "blue",
            "image": "nginx:1.27-alpine",
            "domain": "order.example.com",
            "container_port": 80,
            "blue_port": 18080,
            "green_port": 18081
        });
        let collide_req = HttpRequest::builder()
            .method("POST")
            .uri("/api/nodes/prod/ops/release/stream")
            .header("host", "127.0.0.1:9000")
            .header("content-type", "application/json")
            .header("cookie", format!("koma_sess={}", st.session_secret))
            .header("x-koma-csrf", &st.csrf_token)
            .body(Body::from(serde_json::to_vec(&collide_payload).unwrap()))
            .unwrap();
        let collide_resp = app.clone().oneshot(collide_req).await.unwrap();
        assert_eq!(collide_resp.status(), StatusCode::CONFLICT);

        // 3. P0-02: Cross-window release mutex blocks concurrent release of the same project/env
        let _held = st
            .op_locks
            .try_acquire("release:root@198.51.100.1:22:clean-production")
            .expect("first window acquires release lock");
        let clean_payload = json!({
            "proj_id": "clean",
            "env_name": "production",
            "target_slot": "blue",
            "image": "nginx:1.27-alpine",
            "domain": "clean.example.com",
            "container_port": 80,
            "blue_port": 18090,
            "green_port": 18091
        });
        let second_win_req = HttpRequest::builder()
            .method("POST")
            .uri("/api/nodes/prod/ops/release/stream")
            .header("host", "127.0.0.1:9000")
            .header("content-type", "application/json")
            .header("cookie", format!("koma_sess={}", st.session_secret))
            .header("x-koma-csrf", &st.csrf_token)
            .body(Body::from(serde_json::to_vec(&clean_payload).unwrap()))
            .unwrap();
        let second_win_resp = app.oneshot(second_win_req).await.unwrap();
        assert_eq!(second_win_resp.status(), StatusCode::CONFLICT);
    }
}
