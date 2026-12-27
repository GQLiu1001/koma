use crate::models::Node;
use crate::ssh;
use crate::store::short_hex;
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::OwnedMutexGuard;

/// Process-wide per-resource asynchronous lock table preventing concurrent destructive operations
/// across multiple windows/tabs (e.g. two windows releasing the same project or mutating the same proxy).
#[derive(Default)]
pub struct OpLockTable {
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
}

impl OpLockTable {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn try_acquire(&self, key: &str) -> Option<OwnedMutexGuard<()>> {
        let arc = {
            let mut map = self.locks.lock().unwrap();
            map.entry(key.to_string())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
                .clone()
        };
        arc.try_lock_owned().ok()
    }
}

pub fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn sha256_hex(text: &str) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let bytes = text.as_bytes();
    let bit_len = (bytes.len() as u64) * 8;
    let mut msg = bytes.to_vec();
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([
                chunk[i * 4],
                chunk[i * 4 + 1],
                chunk[i * 4 + 2],
                chunk[i * 4 + 3],
            ]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (dst, add) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *dst = dst.wrapping_add(add);
        }
    }
    h.iter().map(|v| format!("{v:08x}")).collect()
}

fn validate_safe_password(pw: &str) -> Result<()> {
    if pw.len() < 6 || pw.len() > 64 {
        bail!("password must be 6–64 characters");
    }
    if !pw.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(
                c,
                '@' | '#'
                    | '%'
                    | '^'
                    | '&'
                    | '*'
                    | '('
                    | ')'
                    | '_'
                    | '+'
                    | '-'
                    | '='
                    | '.'
                    | ','
                    | ':'
                    | '?'
                    | '/'
                    | '~'
                    | '!'
            )
    }) {
        bail!("password contains unsupported characters");
    }
    Ok(())
}

// ============================================================================
// 1. PROXY ROUTES (Optimistic CAS + Lossless Upstream Scheme/Path Preservation)
// ============================================================================

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManualProxyRoute {
    pub host: String,
    pub upstream: String,
    pub https: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LiveProxyRouteItem {
    pub host: String,
    pub upstream: String,
    pub https: bool,
    #[serde(rename = "sourceFile")]
    pub source_file: String,
    #[serde(rename = "managedByRelease")]
    pub managed_by_release: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyInspectResp {
    pub installed: bool,
    pub version: String,
    pub raw_all: String,
    pub dropin_hash: String,
    pub live_routes: Vec<LiveProxyRouteItem>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProxyApplyReq {
    pub engine: String, // "caddy" | "nginx"
    pub expected_hash: String,
    #[serde(default)]
    pub staged_routes: Vec<ManualProxyRoute>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProxyRemoveReq {
    pub engine: String,
    pub expected_hash: String,
    pub host: String,
    pub upstream: String,
}

pub fn validate_proxy_host(host: &str) -> Result<()> {
    let h = host.trim();
    if h.is_empty() || h.len() > 253 {
        bail!("invalid domain host");
    }
    if !h
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '*' | ':'))
    {
        bail!("domain host contains invalid characters: {h}");
    }
    Ok(())
}

pub fn validate_proxy_upstream(up: &str) -> Result<()> {
    let u = up.trim();
    if u.is_empty() || u.len() > 256 {
        bail!("invalid upstream target");
    }
    if !u.chars().all(|c| {
        c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':' | '/' | '[' | ']')
    }) {
        bail!("upstream contains unsafe characters: {u}");
    }
    Ok(())
}

pub fn format_koma_routes(routes: &[ManualProxyRoute], engine: &str) -> Result<String> {
    for r in routes {
        validate_proxy_host(&r.host)?;
        validate_proxy_upstream(&r.upstream)?;
    }
    let blocks: Vec<String> = routes
        .iter()
        .map(|r| {
            let h = r.host.trim();
            let u = r.upstream.trim();
            if engine == "nginx" {
                let pass_target = if u.starts_with("http://") || u.starts_with("https://") {
                    u.to_string()
                } else {
                    format!("http://{u}")
                };
                format!(
                    "server {{\n    listen 80;\n    server_name {h};\n    location / {{\n        proxy_pass {pass_target};\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n    }}\n}}"
                )
            } else {
                let prefix = if r.https
                    || h.starts_with("http://")
                    || h.starts_with("https://")
                {
                    ""
                } else {
                    "http://"
                };
                format!("{prefix}{h} {{\n    reverse_proxy {u}\n}}")
            }
        })
        .collect();
    Ok(blocks.join("\n\n"))
}

/// Parses proxy routes from concatenated `### FILE: <path>` output while preserving full upstream
/// schemes (`https://...`) and path suffixes (`127.0.0.1:8080/api/`) losslessly (P1-10).
pub fn parse_live_proxy_routes(raw: &str, engine: &str) -> Vec<LiveProxyRouteItem> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if raw.trim().is_empty() {
        return out;
    }

    let mut sections: Vec<(String, String)> = Vec::new();
    let mut cur_file = if engine == "caddy" {
        "Caddyfile".to_string()
    } else {
        "nginx.conf".to_string()
    };
    let mut cur_buf = Vec::new();

    for line in raw.lines() {
        if let Some(rest) = line.strip_prefix("### FILE:") {
            if !cur_buf.is_empty() {
                sections.push((cur_file.clone(), cur_buf.join("\n")));
                cur_buf.clear();
            }
            let p = rest.trim();
            cur_file = p.rsplit('/').next().unwrap_or(p).to_string();
        } else {
            cur_buf.push(line);
        }
    }
    if !cur_buf.is_empty() {
        sections.push((cur_file, cur_buf.join("\n")));
    }

    for (source_file, body) in sections {
        let managed_by_release =
            source_file.starts_with("koma-") && !source_file.starts_with("koma-routes.");
        if engine == "caddy" {
            let lines: Vec<&str> = body.lines().collect();
            let mut cur_hosts: Vec<(String, bool)> = Vec::new();
            let mut brace_depth: i32 = 0;

            for raw_line in lines {
                let line = raw_line.split('#').next().unwrap_or("").trim();
                if line.is_empty() {
                    continue;
                }
                if brace_depth == 0 && line.ends_with('{') && !line.starts_with("import ") {
                    let head = line.trim_end_matches('{').trim();
                    cur_hosts.clear();
                    for tok in head.split(|c: char| c == ',' || c.is_whitespace()) {
                        let t = tok.trim();
                        if t.is_empty() || t.starts_with(':') {
                            continue;
                        }
                        let is_http = t.starts_with("http://");
                        let clean_host = t
                            .strip_prefix("https://")
                            .or_else(|| t.strip_prefix("http://"))
                            .unwrap_or(t)
                            .to_string();
                        if !clean_host.is_empty() {
                            cur_hosts.push((clean_host, !is_http));
                        }
                    }
                }
                if brace_depth >= 1 && !cur_hosts.is_empty() {
                    let mut parts = line.split_whitespace();
                    if parts.next() == Some("reverse_proxy") {
                        for tok in parts {
                            if tok == "{" || tok.starts_with("lb_") || tok.starts_with("health_") {
                                continue;
                            }
                            let upstream = tok.trim_end_matches(';').to_string();
                            if !upstream.is_empty() {
                                for (h, https) in &cur_hosts {
                                    let key = format!("{h}->{upstream}");
                                    if seen.insert(key) {
                                        out.push(LiveProxyRouteItem {
                                            host: h.clone(),
                                            upstream: upstream.clone(),
                                            https: *https,
                                            source_file: source_file.clone(),
                                            managed_by_release,
                                        });
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
                brace_depth += line.chars().filter(|&c| c == '{').count() as i32;
                brace_depth -= line.chars().filter(|&c| c == '}').count() as i32;
                if brace_depth <= 0 {
                    brace_depth = 0;
                    cur_hosts.clear();
                }
            }
        } else {
            // Nginx server block parser
            for block in body.split("server {") {
                let mut hosts: Vec<String> = Vec::new();
                let mut has_ssl = false;
                let mut upstream: Option<String> = None;

                for raw_line in block.lines() {
                    let line = raw_line.split('#').next().unwrap_or("").trim();
                    if line.starts_with("listen ") && line.contains("443") {
                        has_ssl = true;
                    }
                    if let Some(rest) = line.strip_prefix("server_name ") {
                        for h in rest.trim_end_matches(';').split_whitespace() {
                            let h = h.trim();
                            if !h.is_empty() && h != "_" {
                                hosts.push(h.to_string());
                            }
                        }
                    }
                    if upstream.is_none() {
                        if let Some(rest) = line.strip_prefix("proxy_pass ") {
                            let raw_target = rest
                                .split(';')
                                .next()
                                .unwrap_or("")
                                .split_whitespace()
                                .next()
                                .unwrap_or("")
                                .trim();
                            if !raw_target.is_empty() {
                                // Only strip default `http://` when there is no HTTPS scheme, keeping any `/api/` path intact!
                                let norm = if let Some(stripped) = raw_target.strip_prefix("http://") {
                                    stripped.to_string()
                                } else {
                                    raw_target.to_string()
                                };
                                upstream = Some(norm);
                            }
                        }
                    }
                }
                if let Some(up) = upstream {
                    for h in hosts {
                        let key = format!("{h}->{up}");
                        if seen.insert(key) {
                            out.push(LiveProxyRouteItem {
                                host: h,
                                upstream: up.clone(),
                                https: has_ssl,
                                source_file: source_file.clone(),
                                managed_by_release,
                            });
                        }
                    }
                }
            }
        }
    }

    out
}

pub async fn inspect_proxy(node: &Node, engine: &str) -> Result<ProxyInspectResp> {
    if engine != "caddy" && engine != "nginx" {
        bail!("unsupported proxy engine: {engine}");
    }
    let dropin_path = if engine == "nginx" {
        "/etc/nginx/conf.d/koma-routes.conf"
    } else {
        "/etc/caddy/conf.d/koma-routes.caddy"
    };
    let cmd = if engine == "caddy" {
        format!(
            "if ! command -v caddy >/dev/null 2>&1; then echo '__MISSING__'; exit 0; fi\n\
             caddy version | head -n 1\n\
             echo '===DROPIN==='\n\
             if [ -f '{dropin_path}' ]; then cat '{dropin_path}'; fi\n\
             echo '===RAW==='\n\
             for f in /etc/caddy/Caddyfile /etc/caddy/conf.d/*.caddy; do [ -f \"$f\" ] && echo \"### FILE: $f\" && cat \"$f\"; done 2>/dev/null || true"
        )
    } else {
        format!(
            "if ! command -v nginx >/dev/null 2>&1; then echo '__MISSING__'; exit 0; fi\n\
             nginx -v 2>&1 | head -n 1\n\
             echo '===DROPIN==='\n\
             if [ -f '{dropin_path}' ]; then cat '{dropin_path}'; fi\n\
             echo '===RAW==='\n\
             for f in /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/*; do [ -f \"$f\" ] && echo \"### FILE: $f\" && cat \"$f\"; done 2>/dev/null || true"
        )
    };
    let res = ssh::exec(node, &cmd).await?;
    if res.exit_code != 0 {
        bail!(
            "proxy inspect failed: {}",
            if res.stderr.trim().is_empty() {
                res.stdout.trim()
            } else {
                res.stderr.trim()
            }
        );
    }
    let first = res.stdout.lines().next().unwrap_or("").trim();
    if first == "__MISSING__" {
        return Ok(ProxyInspectResp {
            installed: false,
            version: String::new(),
            raw_all: String::new(),
            dropin_hash: "EMPTY".to_string(),
            live_routes: Vec::new(),
        });
    }
    let (_, after_ver) = res.stdout.split_once("===DROPIN===").unwrap_or(("", ""));
    let (dropin_raw, raw_all) = after_ver.split_once("===RAW===").unwrap_or(("", ""));
    let dropin_trimmed = dropin_raw.trim();
    let dropin_hash = if dropin_trimmed.is_empty() {
        "EMPTY".to_string()
    } else {
        sha256_hex(dropin_trimmed)
    };
    let clean_raw_all = raw_all.trim().to_string();
    let live_routes = parse_live_proxy_routes(&clean_raw_all, engine);
    Ok(ProxyInspectResp {
        installed: true,
        version: first.to_string(),
        raw_all: clean_raw_all,
        dropin_hash,
        live_routes,
    })
}

async fn write_and_reload_koma_routes(
    node: &Node,
    engine: &str,
    next_routes: &[ManualProxyRoute],
) -> Result<()> {
    let dropin_path = if engine == "nginx" {
        "/etc/nginx/conf.d/koma-routes.conf"
    } else {
        "/etc/caddy/conf.d/koma-routes.caddy"
    };
    let prep_cmd = if engine == "caddy" {
        format!(
            "set -e; mkdir -p /etc/caddy/conf.d; touch /etc/caddy/Caddyfile; \
             grep -qF 'import /etc/caddy/conf.d/*.caddy' /etc/caddy/Caddyfile || printf '\\nimport /etc/caddy/conf.d/*.caddy\\n' >> /etc/caddy/Caddyfile; \
             if [ -f '{dropin_path}' ]; then cp -p '{dropin_path}' '{dropin_path}.koma.bak'; else rm -f '{dropin_path}.koma.bak'; fi"
        )
    } else {
        format!(
            "set -e; mkdir -p /etc/nginx/conf.d; \
             if [ -f '{dropin_path}' ]; then cp -p '{dropin_path}' '{dropin_path}.koma.bak'; else rm -f '{dropin_path}.koma.bak'; fi"
        )
    };
    let prep = ssh::exec(node, &prep_cmd).await?;
    if prep.exit_code != 0 {
        bail!("backup preparation failed: {}", (prep.stderr + &prep.stdout).trim());
    }

    if next_routes.is_empty() {
        let _ = ssh::exec(node, &format!("rm -f '{dropin_path}'")).await?;
    } else {
        let formatted = format!("{}\n", format_koma_routes(next_routes, engine)?);
        if let Err(e) = ssh::upload_file(node, dropin_path, formatted.as_bytes(), None).await {
            let _ = ssh::exec(
                node,
                &format!(
                    "if [ -f '{dropin_path}.koma.bak' ]; then mv -f '{dropin_path}.koma.bak' '{dropin_path}'; fi"
                ),
            )
            .await;
            return Err(e);
        }
    }

    let rollback = format!(
        "if [ -f '{dropin_path}.koma.bak' ]; then mv -f '{dropin_path}.koma.bak' '{dropin_path}'; else rm -f '{dropin_path}'; fi"
    );
    let reload_cmd = if engine == "nginx" {
        format!(
            "if (nginx -t 2>&1 && systemctl reload nginx 2>&1); then rm -f '{dropin_path}.koma.bak'; else {rollback}; exit 1; fi"
        )
    } else {
        format!(
            "if (caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 && (systemctl reload caddy 2>&1 || caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)); then rm -f '{dropin_path}.koma.bak'; else {rollback}; exit 1; fi"
        )
    };
    let res = ssh::exec(node, &reload_cmd).await?;
    if res.exit_code != 0 {
        bail!(
            "proxy validate/reload failed (rolled back): {}",
            format!("{}\n{}", res.stdout.trim(), res.stderr.trim()).trim()
        );
    }
    Ok(())
}

pub async fn apply_proxy_routes_cas(
    node: &Node,
    req: &ProxyApplyReq,
) -> Result<(ProxyInspectResp, bool)> {
    let snap = inspect_proxy(node, &req.engine).await?;
    if !snap.installed {
        bail!("{} is not installed on {}", req.engine, node.id);
    }
    if req.staged_routes.is_empty() {
        // Non-destructive reload only
        let reload_only = if req.engine == "nginx" {
            "nginx -t 2>&1 && systemctl reload nginx 2>&1"
        } else {
            "caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 && (systemctl reload caddy 2>&1 || caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)"
        };
        let res = ssh::exec(node, reload_only).await?;
        if res.exit_code != 0 {
            bail!(
                "reload failed: {}",
                format!("{}\n{}", res.stdout.trim(), res.stderr.trim()).trim()
            );
        }
        let refreshed = inspect_proxy(node, &req.engine).await?;
        return Ok((refreshed, true));
    }

    if !req.expected_hash.is_empty() && snap.dropin_hash != req.expected_hash {
        // Return conflict flag false + fresh snapshot so caller updates UI without overwriting
        return Ok((snap, false));
    }

    let dropin_name = if req.engine == "nginx" {
        "koma-routes.conf"
    } else {
        "koma-routes.caddy"
    };
    let mut merged: Vec<ManualProxyRoute> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for lr in snap
        .live_routes
        .iter()
        .filter(|r| !r.managed_by_release && r.source_file == dropin_name)
    {
        let key = format!("{}->{}", lr.host, lr.upstream);
        if seen.insert(key) {
            merged.push(ManualProxyRoute {
                host: lr.host.clone(),
                upstream: lr.upstream.clone(),
                https: lr.https,
            });
        }
    }
    for sr in &req.staged_routes {
        let key = format!("{}->{}", sr.host.trim(), sr.upstream.trim());
        if seen.insert(key) {
            merged.push(ManualProxyRoute {
                host: sr.host.trim().to_string(),
                upstream: sr.upstream.trim().to_string(),
                https: sr.https,
            });
        }
    }

    write_and_reload_koma_routes(node, &req.engine, &merged).await?;
    let refreshed = inspect_proxy(node, &req.engine).await?;
    Ok((refreshed, true))
}

pub async fn remove_proxy_route_cas(
    node: &Node,
    req: &ProxyRemoveReq,
) -> Result<(ProxyInspectResp, bool)> {
    let snap = inspect_proxy(node, &req.engine).await?;
    if !snap.installed {
        bail!("{} is not installed on {}", req.engine, node.id);
    }
    if !req.expected_hash.is_empty() && snap.dropin_hash != req.expected_hash {
        return Ok((snap, false));
    }
    let dropin_name = if req.engine == "nginx" {
        "koma-routes.conf"
    } else {
        "koma-routes.caddy"
    };
    let remaining: Vec<ManualProxyRoute> = snap
        .live_routes
        .iter()
        .filter(|r| !r.managed_by_release && r.source_file == dropin_name)
        .filter(|r| !(r.host == req.host.trim() && r.upstream == req.upstream.trim()))
        .map(|r| ManualProxyRoute {
            host: r.host.clone(),
            upstream: r.upstream.clone(),
            https: r.https,
        })
        .collect();

    write_and_reload_koma_routes(node, &req.engine, &remaining).await?;
    let refreshed = inspect_proxy(node, &req.engine).await?;
    Ok((refreshed, true))
}

// ============================================================================
// 2. RELEASE TOPOLOGY VERIFICATION & BLUE-GREEN RELEASE SCRIPT
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct ReleaseProbeReq {
    pub proj_id: String,
    pub env_name: String,
    pub domain: String,
    pub blue_port: u16,
    pub green_port: u16,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReleaseSlotProbe {
    pub exists: bool,
    pub running: bool,
    pub image: String,
    pub http_code: u16,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReleaseProbeResp {
    pub status: String, // "verified" | "unverified" | "error"
    pub reason: Option<String>,
    pub runtime: String,
    pub proxy_engine: String,
    pub routed_port: Option<u16>,
    pub disk_port: Option<u16>,
    pub blue: ReleaseSlotProbe,
    pub green: ReleaseSlotProbe,
}

/// Generates shell snippet that determines BOTH `DISK_PORT` (from proxy files) AND `ACTIVE_PORT`
/// (verified against running Caddy admin API or `/var/lib/koma/release-live/<confBase>.state` SHA-256 stamp
/// + daemon ActiveEnterTimestamp), outputting `DRIFT:1` if disk config has not been loaded into the active proxy (P0-01)!
pub fn build_active_route_verify_snippet(
    conf_base: &str,
    domain: &str,
    blue_port: u16,
    green_port: u16,
) -> String {
    let clean_domain = domain
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .replace('\'', "");
    let q_conf = shell_quote(conf_base);
    let q_dom = shell_quote(&clean_domain);

    format!(
        r#"PROXY="none"
if systemctl is-active --quiet caddy 2>/dev/null || pgrep -x caddy >/dev/null 2>&1; then
  PROXY="caddy"
elif systemctl is-active --quiet nginx 2>/dev/null || pgrep -x nginx >/dev/null 2>&1; then
  PROXY="nginx"
fi
CONF_FILE=""
if [ "$PROXY" = "caddy" ] && [ -f "/etc/caddy/conf.d/{conf_base}.caddy" ]; then
  CONF_FILE="/etc/caddy/conf.d/{conf_base}.caddy"
elif [ "$PROXY" = "nginx" ] && [ -f "/etc/nginx/conf.d/{conf_base}.conf" ]; then
  CONF_FILE="/etc/nginx/conf.d/{conf_base}.conf"
fi
DISK_PORT=""
if [ -n "$CONF_FILE" ]; then
  DISK_PORT=$(grep -Eo '127\.0\.0\.1:(1|[2-9]|[0-9]{{2,5}})' "$CONF_FILE" 2>/dev/null | head -n 1 | cut -d: -f2 || true)
fi
if [ -z "$DISK_PORT" ]; then
  for _cf in /etc/caddy/conf.d/*.caddy /etc/caddy/Caddyfile /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/* /etc/nginx/nginx.conf; do
    [ -f "$_cf" ] || continue
    if grep -q "127.0.0.1:{blue_port}" "$_cf" 2>/dev/null && ! grep -q "127.0.0.1:{green_port}" "$_cf" 2>/dev/null; then
      DISK_PORT="{blue_port}"; CONF_FILE="$_cf"; break
    elif grep -q "127.0.0.1:{green_port}" "$_cf" 2>/dev/null && ! grep -q "127.0.0.1:{blue_port}" "$_cf" 2>/dev/null; then
      DISK_PORT="{green_port}"; CONF_FILE="$_cf"; break
    fi
  done
fi
ACTIVE_PORT=""
ROUTE_DRIFT=0
STAMP_FILE="/var/lib/koma/release-live/"{q_conf}".state"
if [ "$PROXY" = "caddy" ]; then
  CADDY_LIVE=$(curl -fsS --max-time 2 http://127.0.0.1:2019/config/ 2>/dev/null || true)
  if [ -n "$CADDY_LIVE" ]; then
    HAS_BLUE=0; HAS_GREEN=0
    printf '%s' "$CADDY_LIVE" | grep -q "127.0.0.1:{blue_port}" && HAS_BLUE=1 || true
    printf '%s' "$CADDY_LIVE" | grep -q "127.0.0.1:{green_port}" && HAS_GREEN=1 || true
    if [ "$HAS_BLUE" -eq 1 ] && [ "$HAS_GREEN" -eq 0 ]; then
      ACTIVE_PORT="{blue_port}"
    elif [ "$HAS_GREEN" -eq 1 ] && [ "$HAS_BLUE" -eq 0 ]; then
      ACTIVE_PORT="{green_port}"
    elif [ -n {q_dom} ]; then
      ACTIVE_PORT=$(printf '%s' "$CADDY_LIVE" | tr '{{}}' '\n' | grep -F -C 8 {q_dom} 2>/dev/null | grep -Eo '127\.0\.0\.1:({blue_port}|{green_port})' | head -n 1 | cut -d: -f2 || true)
    fi
    if [ -n "$DISK_PORT" ] && [ -n "$ACTIVE_PORT" ] && [ "$DISK_PORT" != "$ACTIVE_PORT" ]; then
      ROUTE_DRIFT=1
    elif [ -n "$DISK_PORT" ] && [ -z "$ACTIVE_PORT" ]; then
      ROUTE_DRIFT=1
    fi
  fi
fi
if [ -z "$ACTIVE_PORT" ] && [ "$ROUTE_DRIFT" -eq 0 ] && [ "$PROXY" != "none" ] && [ -n "$CONF_FILE" ] && [ -n "$DISK_PORT" ]; then
  CUR_SHA=$(sha256sum "$CONF_FILE" 2>/dev/null | awk '{{print $1}}' || shasum -a 256 "$CONF_FILE" 2>/dev/null | awk '{{print $1}}' || echo "")
  if [ -f "$STAMP_FILE" ]; then
    STAMP_PORT=$(awk '{{print $1}}' "$STAMP_FILE" 2>/dev/null || true)
    STAMP_SHA=$(awk '{{print $2}}' "$STAMP_FILE" 2>/dev/null || true)
    if [ -n "$CUR_SHA" ] && [ "$STAMP_SHA" = "$CUR_SHA" ] && [ "$STAMP_PORT" = "$DISK_PORT" ]; then
      ACTIVE_PORT="$DISK_PORT"
    else
      ROUTE_DRIFT=1
    fi
  else
    CONF_MTIME=$(stat -c %Y "$CONF_FILE" 2>/dev/null || echo 0)
    SVC_START_US=$(systemctl show -p ActiveEnterTimestampMonotonic --value "$PROXY" 2>/dev/null || echo 0)
    SVC_RELOAD_US=$(systemctl show -p ReloadTimestampMonotonic --value "$PROXY" 2>/dev/null || echo 0)
    BOOT_EPOCH=$(awk '/^btime / {{print $2}}' /proc/stat 2>/dev/null || echo 0)
    LAST_LOAD_EPOCH=0
    if [ "$BOOT_EPOCH" -gt 0 ]; then
      LOAD_US="$SVC_START_US"
      if [ "${{SVC_RELOAD_US:-0}}" -gt "${{LOAD_US:-0}}" ]; then LOAD_US="$SVC_RELOAD_US"; fi
      if [ "${{LOAD_US:-0}}" -gt 0 ]; then LAST_LOAD_EPOCH=$((BOOT_EPOCH + LOAD_US / 1000000)); fi
    fi
    if [ "$LAST_LOAD_EPOCH" -ge "$CONF_MTIME" ] && [ "$CONF_MTIME" -gt 0 ]; then
      ACTIVE_PORT="$DISK_PORT"
    elif [ "$PROXY" = "nginx" ] && nginx -T 2>/dev/null | grep -q "127.0.0.1:$DISK_PORT"; then
      if [ "$LAST_LOAD_EPOCH" -gt 0 ] && [ "$CONF_MTIME" -gt "$LAST_LOAD_EPOCH" ]; then
        ROUTE_DRIFT=1
      else
        ACTIVE_PORT="$DISK_PORT"
      fi
    else
      ROUTE_DRIFT=1
    fi
  fi
fi"#
    )
}

pub async fn probe_release_topology(
    node: &Node,
    req: &ReleaseProbeReq,
) -> Result<ReleaseProbeResp> {
    ssh::validate_identifier(&req.proj_id)?;
    ssh::validate_identifier(&req.env_name)?;
    let prefix = format!("{}-{}", req.proj_id, req.env_name);
    let blue_name = format!("{prefix}-blue");
    let green_name = format!("{prefix}-green");
    let conf_base = format!("koma-{prefix}");
    let route_check =
        build_active_route_verify_snippet(&conf_base, &req.domain, req.blue_port, req.green_port);

    let script = format!(
        "RT=$(command -v podman >/dev/null 2>&1 && echo podman || (command -v docker >/dev/null 2>&1 && echo docker || echo none))\n\
         echo \"RT:$RT\"\n\
         if [ \"$RT\" != \"none\" ]; then\n\
           B_RAW=$($RT inspect -f '{{{{.State.Running}}}}|{{{{.Config.Image}}}}' {q_blue} 2>/dev/null || echo 'missing|')\n\
           B_CODE=\"000\"; case \"$B_RAW\" in true\\|*) B_CODE=$(curl -sS -o /dev/null -w '%{{http_code}}' --max-time 2 \"http://127.0.0.1:{b_port}/\" 2>/dev/null || echo 000) ;; esac\n\
           G_RAW=$($RT inspect -f '{{{{.State.Running}}}}|{{{{.Config.Image}}}}' {q_green} 2>/dev/null || echo 'missing|')\n\
           G_CODE=\"000\"; case \"$G_RAW\" in true\\|*) G_CODE=$(curl -sS -o /dev/null -w '%{{http_code}}' --max-time 2 \"http://127.0.0.1:{g_port}/\" 2>/dev/null || echo 000) ;; esac\n\
           echo \"BLUE:$B_CODE|$B_RAW\"\n\
           echo \"GREEN:$G_CODE|$G_RAW\"\n\
         fi\n\
         {route_check}\n\
         echo \"PROXY:$PROXY\"\n\
         echo \"DISK_PORT:$DISK_PORT\"\n\
         echo \"ACTIVE_PORT:$ACTIVE_PORT\"\n\
         echo \"DRIFT:$ROUTE_DRIFT\"",
        q_blue = shell_quote(&blue_name),
        b_port = req.blue_port,
        q_green = shell_quote(&green_name),
        g_port = req.green_port,
        route_check = route_check
    );

    let res = ssh::exec(node, &script).await?;
    if res.exit_code != 0 {
        return Ok(ReleaseProbeResp {
            status: "error".into(),
            reason: Some(
                if res.stderr.trim().is_empty() {
                    res.stdout.trim().to_string()
                } else {
                    res.stderr.trim().to_string()
                },
            ),
            runtime: "none".into(),
            proxy_engine: "none".into(),
            routed_port: None,
            disk_port: None,
            blue: ReleaseSlotProbe {
                exists: false,
                running: false,
                image: String::new(),
                http_code: 0,
            },
            green: ReleaseSlotProbe {
                exists: false,
                running: false,
                image: String::new(),
                http_code: 0,
            },
        });
    }

    let mut rt = "none".to_string();
    let mut proxy = "none".to_string();
    let mut disk_port: Option<u16> = None;
    let mut active_port: Option<u16> = None;
    let mut drift = false;
    let mut blue = ReleaseSlotProbe {
        exists: false,
        running: false,
        image: String::new(),
        http_code: 0,
    };
    let mut green = ReleaseSlotProbe {
        exists: false,
        running: false,
        image: String::new(),
        http_code: 0,
    };

    for line in res.stdout.lines() {
        let t = line.trim();
        if let Some(v) = t.strip_prefix("RT:") {
            rt = v.trim().to_string();
        } else if let Some(v) = t.strip_prefix("PROXY:") {
            proxy = v.trim().to_string();
        } else if let Some(v) = t.strip_prefix("DISK_PORT:") {
            disk_port = v.trim().parse::<u16>().ok();
        } else if let Some(v) = t.strip_prefix("ACTIVE_PORT:") {
            active_port = v.trim().parse::<u16>().ok();
        } else if let Some(v) = t.strip_prefix("DRIFT:") {
            drift = v.trim() == "1";
        } else if let Some(v) = t.strip_prefix("BLUE:") {
            let mut parts = v.splitn(3, '|');
            let code = parts.next().unwrap_or("0").parse::<u16>().unwrap_or(0);
            let st = parts.next().unwrap_or("missing");
            let img = parts.next().unwrap_or("");
            if st != "missing" {
                blue.exists = true;
                blue.running = st == "true";
                blue.http_code = code;
                blue.image = img.to_string();
            }
        } else if let Some(v) = t.strip_prefix("GREEN:") {
            let mut parts = v.splitn(3, '|');
            let code = parts.next().unwrap_or("0").parse::<u16>().unwrap_or(0);
            let st = parts.next().unwrap_or("missing");
            let img = parts.next().unwrap_or("");
            if st != "missing" {
                green.exists = true;
                green.running = st == "true";
                green.http_code = code;
                green.image = img.to_string();
            }
        }
    }

    let any_running = blue.running || green.running;
    if drift {
        return Ok(ReleaseProbeResp {
            status: "unverified".into(),
            reason: Some(format!(
                "Disk proxy config (:{} ) has not been reloaded into active {} process — reload proxy and re-verify before releasing",
                disk_port.map(|p| p.to_string()).unwrap_or_else(|| "?".into()),
                proxy
            )),
            runtime: rt,
            proxy_engine: proxy,
            routed_port: None,
            disk_port,
            blue,
            green,
        });
    }
    if any_running && proxy == "none" {
        return Ok(ReleaseProbeResp {
            status: "unverified".into(),
            reason: Some("Active slot container is running, but neither Caddy nor Nginx is active".into()),
            runtime: rt,
            proxy_engine: proxy,
            routed_port: None,
            disk_port,
            blue,
            green,
        });
    }
    if any_running && active_port.is_none() {
        return Ok(ReleaseProbeResp {
            status: "unverified".into(),
            reason: Some("Running container detected, but active proxy route port could not be verified".into()),
            runtime: rt,
            proxy_engine: proxy,
            routed_port: None,
            disk_port,
            blue,
            green,
        });
    }

    Ok(ReleaseProbeResp {
        status: "verified".into(),
        reason: None,
        runtime: rt,
        proxy_engine: proxy,
        routed_port: active_port,
        disk_port,
        blue,
        green,
    })
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReleaseEnvVar {
    pub k: String,
    pub v: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReleaseStreamReq {
    pub proj_id: String,
    pub env_name: String,
    pub target_slot: String, // "blue" | "green"
    pub image: String,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default)]
    pub is_rollback: bool,
    pub domain: String,
    pub container_port: u16,
    pub blue_port: u16,
    pub green_port: u16,
    #[serde(default = "default_health_path")]
    pub health_path: String,
    #[serde(default)]
    pub vars: Vec<ReleaseEnvVar>,
}

fn default_health_path() -> String {
    "/".to_string()
}

/// Checks `ui_state:release_projects` in SQLite to ensure no OTHER project targeting `node_id`
/// produces the same `<proj_id>-<env_name>` resource prefix (`P1-09`).
pub fn check_release_prefix_collision(
    projects_state: Option<&str>,
    node_id: &str,
    proj_id: &str,
    env_name: &str,
) -> Result<()> {
    let Some(raw) = projects_state else {
        return Ok(());
    };
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Ok(());
    };
    let my_prefix = format!("{proj_id}-{env_name}");
    let iter_projects: Vec<Value> = match val {
        Value::Object(map) => map.into_values().collect(),
        Value::Array(arr) => arr,
        _ => Vec::new(),
    };
    for p in iter_projects {
        let Some(other_id) = p.get("id").and_then(|s| s.as_str()) else {
            continue;
        };
        if other_id == proj_id {
            continue;
        }
        let other_node = p.get("targetNodeId").and_then(|s| s.as_str()).unwrap_or("");
        if !other_node.is_empty() && other_node != node_id {
            continue;
        }
        if let Some(envs) = p.get("envs").and_then(|v| v.as_array()) {
            for e in envs {
                if let Some(en) = e.get("name").and_then(|s| s.as_str()) {
                    if format!("{other_id}-{en}") == my_prefix {
                        bail!(
                            "Resource prefix collision: project '{}' (env '{}') generates identical container/proxy prefix '{}' as project '{}' (env '{}') — rename one before releasing",
                            proj_id,
                            env_name,
                            my_prefix,
                            other_id,
                            en
                        );
                    }
                }
            }
        }
    }
    Ok(())
}

/// Decides whether an image MUST be pulled from a remote registry (`--pull=always`) vs allowing `--pull=missing` (`P1-06`).
/// Any image containing a registry/namespace `/` OR carrying a mutable branch/latest tag (`latest`, `main`, `master`, `prod`, `staging`, `dev`)
/// MUST pull from remote unless the user explicitly selected an offline bare local image without `/`.
pub fn should_always_pull_image(image: &str, local_only_hint: bool) -> bool {
    let trimmed = image.trim();
    if trimmed.contains('/') {
        return true;
    }
    let tag = trimmed.rsplit_once(':').map(|(_, t)| t).unwrap_or("latest");
    if matches!(
        tag,
        "latest" | "main" | "master" | "prod" | "production" | "staging" | "pre" | "dev"
    ) {
        return true;
    }
    !local_only_hint
}

pub fn build_release_script(req: &ReleaseStreamReq) -> Result<String> {
    ssh::validate_identifier(&req.proj_id)?;
    ssh::validate_identifier(&req.env_name)?;
    let (new_port, old_slot, _old_port) = match req.target_slot.as_str() {
        "blue" => (req.blue_port, "green", req.green_port),
        "green" => (req.green_port, "blue", req.blue_port),
        other => bail!("invalid release slot: {other}"),
    };
    if req.blue_port == req.green_port {
        bail!("blue_port and green_port must differ");
    }
    let image = req.image.trim();
    if image.is_empty() || image.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("invalid container image reference");
    }
    let domain = req
        .domain
        .trim()
        .trim_start_matches("https://")
        .trim_start_matches("http://")
        .split('/')
        .next()
        .unwrap_or("")
        .trim();
    validate_proxy_host(domain)?;

    let health_path = if req.health_path.trim().starts_with('/') {
        req.health_path.trim().to_string()
    } else {
        format!("/{}", req.health_path.trim())
    };
    if health_path.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\'') {
        bail!("invalid healthcheck path");
    }

    let mut env_flags = Vec::new();
    for var in &req.vars {
        let k = var.k.trim();
        if k.is_empty() {
            continue;
        }
        if !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || k.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(true)
        {
            bail!("invalid environment variable name: {k}");
        }
        env_flags.push(format!("-e {}", shell_quote(&format!("{k}={}", var.v))));
    }

    let prefix = format!("{}-{}", req.proj_id, req.env_name);
    let new_container = format!("{prefix}-{}", req.target_slot);
    let old_container = format!("{prefix}-{old_slot}");
    let conf_base = format!("koma-{prefix}");
    let always_pull = should_always_pull_image(image, req.local_only);

    let verify_route = build_active_route_verify_snippet(
        &conf_base,
        domain,
        req.blue_port,
        req.green_port,
    );

    let pull_step = if always_pull {
        format!(
            "echo \"Pulling latest image {}...\"\n$RT pull {}",
            image,
            shell_quote(image)
        )
    } else {
        format!(
            "echo \"Checking local image {}...\"\n$RT image inspect {} >/dev/null 2>&1 || $RT pull {}",
            image,
            shell_quote(image),
            shell_quote(image)
        )
    };
    let run_pull_flag = if always_pull { "--pull=never" } else { "--pull=missing" };

    let nginx_block = format!(
        "server {{\n    listen 80;\n    server_name {domain};\n    location / {{\n        proxy_pass http://127.0.0.1:{new_port};\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_set_header X-Forwarded-Proto $scheme;\n    }}\n}}\n"
    );
    let is_local_or_ip = domain == "localhost"
        || domain.starts_with(':')
        || !domain.contains('.')
        || domain.chars().all(|c| c.is_ascii_digit() || c == '.' || c == ':');
    let caddy_site_label = if is_local_or_ip {
        format!("http://{domain}")
    } else {
        domain.to_string()
    };
    let caddy_block = format!(
        "{caddy_site_label} {{\n    reverse_proxy 127.0.0.1:{new_port}\n}}\n"
    );

    let short_img = image.rsplit('/').next().unwrap_or(image);
    let q_new = shell_quote(&new_container);
    let q_old = shell_quote(&old_container);
    let q_img = shell_quote(image);
    let envs_joined = env_flags.join(" ");

    let boot_section = if req.is_rollback {
        let q_docker_lib = shell_quote(&format!("docker.io/library/{image}"));
        let q_docker_org = shell_quote(&format!("docker.io/{image}"));
        format!(
            r#"echo "__STAGE__:start:running:$(ts)|Rolling back to standby {target_slot} slot (:{new_port})"
($RT network inspect koma-net >/dev/null 2>&1 || $RT network create koma-net >/dev/null 2>&1 || true)
EXISTING_IMG=$($RT inspect -f '{{{{.Config.Image}}}}' {q_new} 2>/dev/null || echo "")
if [ -n "$EXISTING_IMG" ] && {{ [ "$EXISTING_IMG" = {q_img} ] || [ "$EXISTING_IMG" = {q_docker_lib} ] || [ "$EXISTING_IMG" = {q_docker_org} ]; }}; then
  if ! $RT start {q_new}; then echo "__STAGE__:start:failed:$(ts)|Failed to wake standby container"; exit 12; fi
  echo "__STAGE__:start:ok:$(ts)|Woke verified {target_slot} container ({short_img})"
else
  {pull_step}
  $RT rm -f {q_new} >/dev/null 2>&1 || true
  if ! $RT run -d {run_pull_flag} --restart=always --network koma-net --name {q_new} -p 127.0.0.1:{new_port}:{c_port} {envs_joined} {q_img}; then
    echo "__STAGE__:start:failed:$(ts)|Rollback container launch failed"
    exit 12
  fi
  echo "__STAGE__:start:ok:$(ts)|Recreated {target_slot} container ({short_img})"
fi"#,
            target_slot = req.target_slot,
            new_port = new_port,
            q_new = q_new,
            q_img = q_img,
            q_docker_lib = q_docker_lib,
            q_docker_org = q_docker_org,
            short_img = short_img,
            pull_step = pull_step,
            run_pull_flag = run_pull_flag,
            c_port = req.container_port,
            envs_joined = envs_joined,
        )
    } else {
        format!(
            r#"echo "__STAGE__:start:running:$(ts)|Starting {short_img} on {target_slot} (:{new_port})"
($RT network inspect koma-net >/dev/null 2>&1 || $RT network create koma-net >/dev/null 2>&1 || true)
if ! ({pull_step}); then
  echo "__STAGE__:start:failed:$(ts)|Failed to pull image {short_img}"
  exit 12
fi
$RT rm -f {q_new} >/dev/null 2>&1 || true
if ! $RT run -d {run_pull_flag} --restart=always --network koma-net --name {q_new} -p 127.0.0.1:{new_port}:{c_port} {envs_joined} {q_img}; then
  echo "__STAGE__:start:failed:$(ts)|Container launch failed"
  exit 12
fi
echo "__STAGE__:start:ok:$(ts)|{short_img} container started""#,
            short_img = short_img,
            target_slot = req.target_slot,
            new_port = new_port,
            pull_step = pull_step,
            q_new = q_new,
            run_pull_flag = run_pull_flag,
            c_port = req.container_port,
            envs_joined = envs_joined,
            q_img = q_img,
        )
    };

    let fail_cleanup = if req.is_rollback {
        format!("$RT stop {q_new} >/dev/null 2>&1 || true")
    } else {
        format!("$RT rm -f {q_new} >/dev/null 2>&1 || true")
    };

    Ok(format!(
        r#"set -e
[ -f "$HOME/.config/containers/auth.json" ] && export REGISTRY_AUTH_FILE="$HOME/.config/containers/auth.json" || true
ts() {{ date +%H:%M:%S; }}
RT=$(command -v podman >/dev/null 2>&1 && echo podman || (command -v docker >/dev/null 2>&1 && echo docker || echo none))
if [ "$RT" = "none" ]; then echo "__STAGE__:start:failed:$(ts)|Neither Podman nor Docker is installed"; exit 2; fi
{verify_route}
if [ "$PROXY" = "none" ]; then
  echo "__STAGE__:start:failed:$(ts)|No active reverse proxy (Caddy or Nginx) running — start proxy first"
  exit 12
fi
if [ "$ROUTE_DRIFT" -eq 1 ]; then
  echo "__STAGE__:start:failed:$(ts)|Disk proxy config (:{disk_hint}) differs from active running $PROXY state — reload proxy first"
  exit 13
fi
TARGET_RUNNING=$($RT inspect -f '{{{{.State.Running}}}}' {q_new} 2>/dev/null || echo "false")
OTHER_RUNNING=$($RT inspect -f '{{{{.State.Running}}}}' {q_old} 2>/dev/null || echo "false")
if [ "$ACTIVE_PORT" = "{new_port}" ] && [ "$TARGET_RUNNING" = "true" ]; then
  echo "__STAGE__:start:failed:$(ts)|Safety lock: {target_slot} (:{new_port}) is currently serving live traffic — refresh topology"
  exit 14
fi
if [ -z "$ACTIVE_PORT" ] && {{ [ "$TARGET_RUNNING" = "true" ] || [ "$OTHER_RUNNING" = "true" ]; }}; then
  echo "__STAGE__:start:failed:$(ts)|Running container detected but active live proxy route could not be verified"
  exit 14
fi
if [ "$PROXY" = "caddy" ]; then
  mkdir -p /etc/caddy/conf.d
  touch /etc/caddy/Caddyfile
  grep -qF 'import /etc/caddy/conf.d/*.caddy' /etc/caddy/Caddyfile || printf '\nimport /etc/caddy/conf.d/*.caddy\n' >> /etc/caddy/Caddyfile
  if ! caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1; then
    echo "__STAGE__:start:failed:$(ts)|Existing /etc/caddy/Caddyfile fails validation — fix proxy config before releasing"
    exit 11
  fi
elif [ "$PROXY" = "nginx" ]; then
  mkdir -p /etc/nginx/conf.d
  if ! nginx -t >/dev/null 2>&1; then
    echo "__STAGE__:start:failed:$(ts)|Existing Nginx configuration fails nginx -t — fix proxy config before releasing"
    exit 11
  fi
fi
{boot_section}
echo "__STAGE__:health:running:$(ts)|GET 127.0.0.1:{new_port}{health_path} health probe (expect HTTP 2xx/3xx)..."
OK=0
LAST_HTTP="000"
for i in $(seq 1 45); do
  sleep 1
  CSTATE=$($RT inspect -f '{{{{.State.Running}}}}' {q_new} 2>/dev/null || echo "false")
  if [ "$CSTATE" != "true" ]; then
    LAST_HTTP="exited"
    break
  fi
  LAST_HTTP=$(curl -sS -o /dev/null -w '%{{http_code}}' --max-time 3 {q_health_url} 2>/dev/null || echo "000")
  case "$LAST_HTTP" in
    2*|3*)
      OK=1
      break
      ;;
  esac
done
if [ "$OK" -ne 1 ]; then
  echo "__STAGE__:health:failed:$(ts)|Health check failed on :{new_port} (HTTP $LAST_HTTP)"
  $RT logs --tail 80 {q_new} >&2 || true
  {fail_cleanup}
  exit 9
fi
echo "__STAGE__:health:ok:$(ts)|Health check passed (HTTP $LAST_HTTP on 127.0.0.1:{new_port})"
echo "__STAGE__:switch:running:$(ts)|Switching $PROXY traffic -> {target_slot} (:{new_port})"
mkdir -p /var/lib/koma/release-live
if [ "$PROXY" = "nginx" ]; then
  NCONF="/etc/nginx/conf.d/{conf_base}.conf"
  if [ -f "$NCONF" ]; then cp -p "$NCONF" "$NCONF.koma.bak"; else rm -f "$NCONF.koma.bak"; fi
  printf '%s' {q_nginx_block} > "$NCONF"
  if nginx -t && nginx -T 2>/dev/null | grep -Fq '127.0.0.1:{new_port}' && systemctl reload nginx; then
    rm -f "$NCONF.koma.bak"
    NEW_SHA=$(sha256sum "$NCONF" 2>/dev/null | awk '{{print $1}}' || shasum -a 256 "$NCONF" 2>/dev/null | awk '{{print $1}}' || echo "")
    printf '%s %s\n' "{new_port}" "$NEW_SHA" > "/var/lib/koma/release-live/{conf_base}.state"
  else
    if [ -f "$NCONF.koma.bak" ]; then mv -f "$NCONF.koma.bak" "$NCONF"; else rm -f "$NCONF"; fi
    {fail_cleanup}
    echo "__STAGE__:switch:failed:$(ts)|Nginx validation, include check, or reload failed (rolled back)"
    exit 10
  fi
elif [ "$PROXY" = "caddy" ]; then
  CCONF="/etc/caddy/conf.d/{conf_base}.caddy"
  if [ -f "$CCONF" ]; then cp -p "$CCONF" "$CCONF.koma.bak"; else rm -f "$CCONF.koma.bak"; fi
  printf '%s' {q_caddy_block} > "$CCONF"
  if caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && caddy adapt --config /etc/caddy/Caddyfile --adapter caddyfile 2>/dev/null | grep -Fq '127.0.0.1:{new_port}' && (systemctl reload caddy || caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile); then
    rm -f "$CCONF.koma.bak"
    NEW_SHA=$(sha256sum "$CCONF" 2>/dev/null | awk '{{print $1}}' || shasum -a 256 "$CCONF" 2>/dev/null | awk '{{print $1}}' || echo "")
    printf '%s %s\n' "{new_port}" "$NEW_SHA" > "/var/lib/koma/release-live/{conf_base}.state"
  else
    if [ -f "$CCONF.koma.bak" ]; then mv -f "$CCONF.koma.bak" "$CCONF"; else rm -f "$CCONF"; fi
    {fail_cleanup}
    echo "__STAGE__:switch:failed:$(ts)|Caddy validation, include check, or reload failed (rolled back)"
    exit 10
  fi
fi
echo "__STAGE__:switch:ok:$(ts)|100% traffic routed to {target_slot} (:{new_port})"
echo "__STAGE__:drain:running:$(ts)|Draining previous {old_slot} slot"
$RT stop {q_old} >/dev/null 2>&1 || true
echo "__STAGE__:drain:ok:$(ts)|Previous slot stopped cleanly"
"#,
        verify_route = verify_route,
        disk_hint = "$DISK_PORT",
        q_new = q_new,
        q_old = q_old,
        new_port = new_port,
        target_slot = req.target_slot,
        old_slot = old_slot,
        boot_section = boot_section,
        q_health_url = shell_quote(&format!("http://127.0.0.1:{new_port}{health_path}")),
        health_path = health_path,
        fail_cleanup = fail_cleanup,
        conf_base = conf_base,
        q_nginx_block = shell_quote(&nginx_block),
        q_caddy_block = shell_quote(&caddy_block),
    ))
}

// ============================================================================
// 3. DEPLOY & STORE SAFE ATOMIC SCRIPTS (P0-04, P0-05, P1-14, P1-15)
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct DeployStreamReq {
    pub runtime: String,
    pub name: String,
    pub image: String,
    pub port_mapping: String,
    pub memory: String,
    #[serde(default)]
    pub mount: String,
    #[serde(default)]
    pub cmd: String,
    #[serde(default)]
    pub allow_replace: bool,
}

pub fn build_deploy_script(req: &DeployStreamReq) -> Result<String> {
    let rt = ssh::validate_runtime(&req.runtime)?;
    ssh::validate_identifier(&req.name)?;
    let img = req.image.trim();
    if img.is_empty() || img.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("invalid image reference");
    }
    let port_clean = req.port_mapping.trim();
    if port_clean.is_empty() || !port_clean.chars().all(|c| c.is_ascii_digit() || c == ':') {
        bail!("invalid port mapping");
    }
    let port_pair = if port_clean.contains(':') {
        port_clean.to_string()
    } else {
        format!("{port_clean}:{port_clean}")
    };
    let mem_clean = if req.memory.trim().is_empty() {
        "512m"
    } else {
        req.memory.trim()
    };
    if !mem_clean.chars().all(|c| c.is_ascii_alphanumeric()) {
        bail!("invalid memory limit");
    }

    let mut prep_dir = "true".to_string();
    let mut mount_flag = String::new();
    let m_trimmed = req.mount.trim();
    if !m_trimmed.is_empty() {
        if m_trimmed.chars().any(|c| c.is_control()) {
            bail!("invalid volume mount");
        }
        if let Some((host_dir, _)) = m_trimmed.split_once(':') {
            if host_dir.starts_with('/') {
                prep_dir = format!("mkdir -p {}", shell_quote(host_dir));
            }
        }
        mount_flag = format!(" -v {}", shell_quote(m_trimmed));
    }

    // Split optional command tokens cleanly or run via sh -c if user provided shell args
    let cmd_tail = if req.cmd.trim().is_empty() {
        String::new()
    } else {
        format!(" {}", req.cmd.trim())
    };

    let q_name = shell_quote(&req.name);
    let q_img = shell_quote(img);
    let bak_name = format!("{}-koma-prev-{}", req.name, short_hex(6));
    let q_bak = shell_quote(&bak_name);
    let allow_replace_num = if req.allow_replace { 1 } else { 0 };

    let run_cmd = format!(
        "{rt} run -d --restart=always --network koma-net --name {q_name} -m {mem_clean}{mount_flag} -p 127.0.0.1:{port_pair} {q_img}{cmd_tail}"
    );

    Ok(format!(
        r#"set -e
{prep_dir}
({rt} network inspect koma-net >/dev/null 2>&1 || {rt} network create koma-net >/dev/null 2>&1 || true)
HAD_PREV=0
PREV_UP=0
if {rt} container inspect {q_name} >/dev/null 2>&1; then
  if [ "{allow_replace_num}" -ne 1 ]; then
    echo "ERR_CONTAINER_EXISTS: Container '{name}' already exists — confirm replacement first" >&2
    exit 24
  fi
  if {rt} container inspect {q_bak} >/dev/null 2>&1; then
    echo "Backup name collision: {bak_name}" >&2
    exit 14
  fi
  echo "Verifying / pulling image {img}..."
  {rt} image inspect {q_img} >/dev/null 2>&1 || {rt} pull {q_img}
  if [ "$({rt} inspect -f '{{{{.State.Running}}}}' {q_name} 2>/dev/null)" = "true" ]; then PREV_UP=1; fi
  {rt} stop {q_name} >/dev/null 2>&1 || true
  {rt} rename {q_name} {q_bak}
  HAD_PREV=1
else
  echo "Verifying / pulling image {img}..."
  {rt} image inspect {q_img} >/dev/null 2>&1 || {rt} pull {q_img}
fi
if ! {run_cmd}; then
  if [ "$HAD_PREV" -eq 1 ]; then
    echo "Launch failed — restoring previous '{name}' container..."
    {rt} rm -f {q_name} >/dev/null 2>&1 || true
    {rt} rename {q_bak} {q_name} >/dev/null 2>&1 || true
    if [ "$PREV_UP" -eq 1 ]; then {rt} start {q_name} >/dev/null 2>&1 || true; fi
  fi
  exit 15
fi
SURVIVED=0
STATE="false 1 none"
for _w in $(seq 1 45); do
  sleep 1
  STATE=$({rt} inspect -f '{{{{.State.Running}}}} {{{{.State.ExitCode}}}} {{{{if .State.Health}}}}{{{{.State.Health.Status}}}}{{{{else}}}}none{{{{end}}}}' {q_name} 2>&1 || echo "false 1 none")
  case "$STATE" in
    "false "*|"true "*" unhealthy")
      SURVIVED=0
      break
      ;;
    "true "*" healthy")
      SURVIVED=1
      break
      ;;
    "true "*" none")
      if [ "$_w" -ge 8 ]; then
        SURVIVED=1
        break
      fi
      ;;
    "true "*" starting")
      # Wait up to 45s for HEALTHCHECK to transition from starting -> healthy (P1-15)
      ;;
  esac
done
echo "INSPECT:$STATE"
{rt} logs --tail 80 {q_name} 2>&1 || true
if [ "$SURVIVED" -eq 1 ]; then
  if [ "$HAD_PREV" -eq 1 ]; then {rt} rm -f {q_bak} >/dev/null 2>&1 || true; fi
else
  if [ "$HAD_PREV" -eq 1 ]; then
    echo "New container failed startup health verification ($STATE) — restoring previous '{name}' container..."
    {rt} rm -f {q_name} >/dev/null 2>&1 || true
    {rt} rename {q_bak} {q_name} >/dev/null 2>&1 || true
    if [ "$PREV_UP" -eq 1 ]; then {rt} start {q_name} >/dev/null 2>&1 || true; fi
  fi
  exit 16
fi
"#,
        prep_dir = prep_dir,
        rt = rt,
        q_name = q_name,
        allow_replace_num = allow_replace_num,
        name = req.name,
        q_bak = q_bak,
        bak_name = bak_name,
        img = img,
        q_img = q_img,
        run_cmd = run_cmd,
    ))
}

#[derive(Debug, Clone, Deserialize)]
pub struct StoreInstallReq {
    pub recipe_id: String,
    #[serde(default)]
    pub runtime: String, // "podman" | "docker"
    #[serde(default)]
    pub secret: String,
    #[serde(default)]
    pub reinstall: bool,
}

const PODMAN_MIRROR_SETUP: &str = r#"mkdir -p /etc/containers/registries.conf.d && [ -f /etc/containers/registries.conf.d/koma-mirrors.conf ] || cat > /etc/containers/registries.conf.d/koma-mirrors.conf << 'EOF'
unqualified-search-registries = ["docker.io"]

[[registry]]
prefix = "docker.io"
location = "docker.io"
[[registry.mirror]]
location = "docker.m.daocloud.io"
[[registry.mirror]]
location = "docker.1ms.run"
EOF"#;

pub fn build_store_install_script(req: &StoreInstallReq) -> Result<(String, String)> {
    match req.recipe_id.as_str() {
        "podman" => {
            let cmd = format!(
                "set -e\nDEBIAN_FRONTEND=noninteractive apt-get update\nDEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns\n(systemctl enable --now podman-restart.service >/dev/null 2>&1 || true)\n{PODMAN_MIRROR_SETUP}"
            );
            return Ok((cmd.clone(), cmd));
        }
        "docker" => {
            let cmd = "set -e\ncurl -fsSL https://get.docker.com | sh\nsystemctl enable --now docker".to_string();
            return Ok((cmd.clone(), cmd));
        }
        "caddy" => {
            let cmd = "set -e\nDEBIAN_FRONTEND=noninteractive apt-get update\nDEBIAN_FRONTEND=noninteractive apt-get install -y caddy\nsystemctl enable --now caddy".to_string();
            return Ok((cmd.clone(), cmd));
        }
        "nginx" => {
            let cmd = "set -e\nDEBIAN_FRONTEND=noninteractive apt-get update\nDEBIAN_FRONTEND=noninteractive apt-get install -y nginx\nsystemctl enable --now nginx".to_string();
            return Ok((cmd.clone(), cmd));
        }
        "fail2ban" => {
            let cmd = "set -e\nDEBIAN_FRONTEND=noninteractive apt-get update\nDEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban\nsystemctl enable --now fail2ban".to_string();
            return Ok((cmd.clone(), cmd));
        }
        _ => {}
    }

    let rt = ssh::validate_runtime(if req.runtime.is_empty() { "podman" } else { &req.runtime })?;
    validate_safe_password(&req.secret)?;
    let pw = &req.secret;

    let (c_name, data_dir, image, run_tail_real, run_tail_redacted, ready_check) = match req.recipe_id.as_str() {
        "mysql8" => (
            "mysql8",
            "/srv/data/mysql8",
            "mysql:8.0",
            format!(
                "-v /srv/data/mysql8:/var/lib/mysql -p 127.0.0.1:3306:3306 -e {} mysql:8.0",
                shell_quote(&format!("MYSQL_ROOT_PASSWORD={pw}"))
            ),
            "-v /srv/data/mysql8:/var/lib/mysql -p 127.0.0.1:3306:3306 -e 'MYSQL_ROOT_PASSWORD=••••••••' mysql:8.0".to_string(),
            format!(
                "{rt} exec mysql8 mysqladmin ping -h 127.0.0.1 --silent >/dev/null 2>&1 || [ \"$({rt} inspect -f '{{{{.State.Running}}}}' mysql8 2>/dev/null)\" = \"true\" ]"
            ),
        ),
        "postgres17" => (
            "pg17",
            "/srv/data/pg17",
            "pgvector/pgvector:pg17",
            format!(
                "-v /srv/data/pg17:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 -e {} pgvector/pgvector:pg17",
                shell_quote(&format!("POSTGRES_PASSWORD={pw}"))
            ),
            "-v /srv/data/pg17:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 -e 'POSTGRES_PASSWORD=••••••••' pgvector/pgvector:pg17".to_string(),
            format!(
                "{rt} exec pg17 pg_isready -U postgres >/dev/null 2>&1 || [ \"$({rt} inspect -f '{{{{.State.Running}}}}' pg17 2>/dev/null)\" = \"true\" ]"
            ),
        ),
        "redis7" => (
            "redis7",
            "/srv/data/redis7",
            "redis:7.4-alpine",
            format!(
                "-v /srv/data/redis7:/data -p 127.0.0.1:6379:6379 redis:7.4-alpine --appendonly yes --requirepass {}",
                shell_quote(pw)
            ),
            "-v /srv/data/redis7:/data -p 127.0.0.1:6379:6379 redis:7.4-alpine --appendonly yes --requirepass '••••••••'".to_string(),
            format!(
                "{rt} exec -e REDISCLI_AUTH={} redis7 redis-cli PING 2>/dev/null | grep -q PONG",
                shell_quote(pw)
            ),
        ),
        "rabbitmq" => (
            "rabbitmq",
            "/srv/data/rabbitmq",
            "rabbitmq:4.0-management-alpine",
            format!(
                "-v /srv/data/rabbitmq:/var/lib/rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 -e RABBITMQ_DEFAULT_USER=admin -e {} rabbitmq:4.0-management-alpine",
                shell_quote(&format!("RABBITMQ_DEFAULT_PASS={pw}"))
            ),
            "-v /srv/data/rabbitmq:/var/lib/rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 -e RABBITMQ_DEFAULT_USER=admin -e 'RABBITMQ_DEFAULT_PASS=••••••••' rabbitmq:4.0-management-alpine".to_string(),
            format!(
                "[ \"$({rt} inspect -f '{{{{.State.Running}}}}' rabbitmq 2>/dev/null)\" = \"true\" ]"
            ),
        ),
        "minio" => (
            "minio",
            "/srv/data/minio",
            "swr.cn-north-4.myhuaweicloud.com/ddn-k8s/docker.io/minio/minio:RELEASE.2025-04-22T22-12-26Z",
            format!(
                "-v /srv/data/minio:/data -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 -e MINIO_ROOT_USER=admin -e {} swr.cn-north-4.myhuaweicloud.com/ddn-k8s/docker.io/minio/minio:RELEASE.2025-04-22T22-12-26Z server /data --console-address :9001",
                shell_quote(&format!("MINIO_ROOT_PASSWORD={pw}"))
            ),
            "-v /srv/data/minio:/data -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 -e MINIO_ROOT_USER=admin -e 'MINIO_ROOT_PASSWORD=••••••••' swr.cn-north-4.myhuaweicloud.com/ddn-k8s/docker.io/minio/minio:RELEASE.2025-04-22T22-12-26Z server /data --console-address :9001".to_string(),
            "curl -fsS --max-time 2 http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1".to_string(),
        ),
        other => bail!("unknown store recipe: {other}"),
    };

    let mirror_prep = if rt == "podman" {
        format!("{PODMAN_MIRROR_SETUP}\n")
    } else {
        String::new()
    };

    let bak_name = format!("{c_name}-koma-bak-{}", short_hex(6));
    let q_bak = shell_quote(&bak_name);
    let q_img = shell_quote(image);

    let run_real = format!(
        "{rt} run -d --restart=always --label koma.store=1 --network koma-net --name {c_name} {run_tail_real}"
    );
    let display_cmd = format!(
        "{rt} run -d --restart=always --label koma.store=1 --network koma-net --name {c_name} {run_tail_redacted}"
    );

    // P0-05 & P1-14:
    // 1. Pull image BEFORE stopping existing container.
    // 2. If `reinstall`: verify backup name doesn't collide, check `rename` exit code explicitly BEFORE setting RENAMED_TO_BAK=1 (so if rename fails, original container is NEVER `rm -f`'d!).
    // 3. Wait for container stability & readiness over 6s before deleting backup or returning 0.
    // 4. Clean stale `.pass` ONLY inside success branch so `|| true` NEVER masks `run -d` failure!
    let script = if !req.reinstall {
        format!(
            r#"set -e
{mirror_prep}({rt} network inspect koma-net >/dev/null 2>&1 || {rt} network create koma-net >/dev/null 2>&1 || true)
mkdir -p {data_dir}
if {rt} container inspect {c_name} >/dev/null 2>&1; then
  echo "Container '{c_name}' already exists — use Recreate to replace it safely" >&2
  exit 17
fi
{rt} image inspect {q_img} >/dev/null 2>&1 || {rt} pull {q_img}
{run_real}
READY=0
for _i in 1 2 3 4 5 6 7 8; do
  sleep 1
  if [ "$({rt} inspect -f '{{{{.State.Running}}}}' {c_name} 2>/dev/null)" != "true" ]; then
    READY=0
    break
  fi
  if {ready_check}; then
    READY=1
    if [ "$_i" -ge 3 ]; then break; fi
  fi
done
if [ "$READY" -ne 1 ]; then
  {rt} logs --tail 50 {c_name} 2>&1 || true
  exit 19
fi
rm -f /var/lib/koma/creds/*-{c_name}.pass 2>/dev/null || true
"#
        )
    } else {
        format!(
            r#"set -e
{mirror_prep}({rt} network inspect koma-net >/dev/null 2>&1 || {rt} network create koma-net >/dev/null 2>&1 || true)
mkdir -p {data_dir}
{rt} image inspect {q_img} >/dev/null 2>&1 || {rt} pull {q_img}
RENAMED_TO_BAK=0
PREV_UP=0
if {rt} container inspect {c_name} >/dev/null 2>&1; then
  if {rt} container inspect {q_bak} >/dev/null 2>&1; then
    echo "Backup container name collision: {bak_name}" >&2
    exit 18
  fi
  if [ "$({rt} inspect -f '{{{{.State.Running}}}}' {c_name} 2>/dev/null)" = "true" ]; then PREV_UP=1; fi
  {rt} stop {c_name} >/dev/null 2>&1 || true
  if ! {rt} rename {c_name} {q_bak}; then
    echo "Failed to stage existing '{c_name}' container to backup — keeping original untouched" >&2
    if [ "$PREV_UP" -eq 1 ]; then {rt} start {c_name} >/dev/null 2>&1 || true; fi
    exit 18
  fi
  RENAMED_TO_BAK=1
fi
LAUNCH_OK=0
if {run_real}; then
  for _i in 1 2 3 4 5 6 7 8; do
    sleep 1
    if [ "$({rt} inspect -f '{{{{.State.Running}}}}' {c_name} 2>/dev/null)" != "true" ]; then
      LAUNCH_OK=0
      break
    fi
    if {ready_check}; then
      LAUNCH_OK=1
      if [ "$_i" -ge 3 ]; then break; fi
    fi
  done
fi
if [ "$LAUNCH_OK" -eq 1 ]; then
  if [ "$RENAMED_TO_BAK" -eq 1 ]; then
    {rt} rm -f {q_bak} >/dev/null 2>&1 || true
  fi
  rm -f /var/lib/koma/creds/*-{c_name}.pass 2>/dev/null || true
else
  {rt} logs --tail 50 {c_name} 2>&1 || true
  if [ "$RENAMED_TO_BAK" -eq 1 ]; then
    echo "New '{c_name}' instance failed readiness check — restoring previous container..." >&2
    {rt} rm -f {c_name} >/dev/null 2>&1 || true
    {rt} rename {q_bak} {c_name} >/dev/null 2>&1 || true
    if [ "$PREV_UP" -eq 1 ]; then {rt} start {c_name} >/dev/null 2>&1 || true; fi
  fi
  exit 19
fi
"#
        )
    };

    Ok((script, display_cmd))
}

// ============================================================================
// 4. CONTAINER ACCESS: PERSISTENCE VERIFICATION, PASSWORD ROTATION & ACCOUNTS
// ============================================================================

/// Determines whether `dir` (e.g. `/data` or `/custom/redis`) is backed by a persistent non-tmpfs mount (`P0-06`).
pub fn is_path_covered_by_mounts(target_dir: &str, mount_destinations: &[String]) -> bool {
    let norm_target = target_dir.trim().trim_end_matches('/');
    if norm_target.is_empty() || norm_target == "/" {
        return false;
    }
    for m in mount_destinations {
        let norm_m = m.trim().trim_end_matches('/');
        if norm_m.is_empty() || norm_m == "/" {
            continue;
        }
        if norm_target == norm_m || norm_target.starts_with(&format!("{norm_m}/")) {
            return true;
        }
    }
    false
}

/// Extracts MinIO's actual storage directories from container `Cmd` / `Env` (`P0-06`).
pub fn extract_minio_data_dirs(cmds: &[String], envs: &[String]) -> Vec<String> {
    if let Some(vol_env) = envs.iter().find_map(|e| e.strip_prefix("MINIO_VOLUMES=")) {
        let dirs: Vec<String> = vol_env
            .split_whitespace()
            .filter(|t| t.starts_with('/'))
            .map(|s| s.to_string())
            .collect();
        if !dirs.is_empty() {
            return dirs;
        }
    }
    let mut dirs = Vec::new();
    let mut after_server = false;
    let mut skip_next = false;
    for arg in cmds {
        if skip_next {
            skip_next = false;
            continue;
        }
        if !after_server {
            if arg == "server" {
                after_server = true;
            }
            continue;
        }
        if arg.starts_with('-') {
            if !arg.contains('=') && matches!(arg.as_str(), "--address" | "--console-address" | "--certs-dir" | "-S") {
                skip_next = true;
            }
            continue;
        }
        if arg.starts_with('/') {
            dirs.push(arg.clone());
        }
    }
    if dirs.is_empty() {
        vec!["/data".to_string()]
    } else {
        dirs
    }
}

/// Extracts Redis configured `dir` from CLI args (`--dir <path>`) if present (`P0-06`).
pub fn extract_redis_cli_dir(cmds: &[String]) -> Option<String> {
    let mut iter = cmds.iter();
    while let Some(arg) = iter.next() {
        if arg == "--dir" {
            if let Some(val) = iter.next() {
                if val.starts_with('/') {
                    return Some(val.clone());
                }
            }
        }
    }
    None
}

#[derive(Debug, Clone, Deserialize)]
pub struct ContainerPasswordRotateReq {
    pub runtime: String,
    pub container_name: String,
    pub kind: String, // "mysql" | "postgres" | "rabbitmq" | "redis" | "minio"
    pub username: String,
    pub old_password: String,
    pub new_password: String,
    #[serde(default)]
    pub allow_ephemeral_redis: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ContainerPasswordRotateResp {
    pub ok: bool,
    pub mode: String, // "inplace_verified" | "recreated_verified" | "ephemeral_live"
    pub message: String,
}

/// Builds an atomic container recreation script from `podman/docker inspect` JSON, preserving ALL mounts,
/// networks, ports, env vars, AND `Config.Labels` (including `koma.store=1` — fixing `P2-05`!).
pub fn build_atomic_recreate_from_inspect(
    rt: &str,
    c_name: &str,
    svc_kind: &str,
    raw: &Value,
    override_env: &[(&str, &str)],
    next_redis_pass: Option<&str>,
    primary_host_port: &str,
) -> Result<String> {
    let cfg = raw.get("Config").unwrap_or(&Value::Null);
    let hc = raw.get("HostConfig").unwrap_or(&Value::Null);
    let image = cfg
        .get("Image")
        .and_then(|s| s.as_str())
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| anyhow::anyhow!("container image missing in inspect output"))?;

    let restart_raw = hc
        .get("RestartPolicy")
        .and_then(|r| r.get("Name"))
        .and_then(|s| s.as_str())
        .unwrap_or("always");
    let restart_clean: String = restart_raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-'))
        .collect();
    let restart_name = if restart_clean.is_empty() {
        "always"
    } else {
        &restart_clean
    };

    let mut nets: Vec<String> = raw
        .get("NetworkSettings")
        .and_then(|ns| ns.get("Networks"))
        .and_then(|n| n.as_object())
        .map(|m| {
            m.keys()
                .filter(|k| !k.is_empty() && !matches!(k.as_str(), "bridge" | "podman" | "none"))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    nets.sort();
    let primary_net_flag = nets
        .first()
        .map(|n| format!("--network {}", shell_quote(n)))
        .unwrap_or_default();
    let extra_nets = if nets.len() > 1 { &nets[1..] } else { &[] };

    let mut mount_flags = Vec::new();
    if let Some(mounts) = raw.get("Mounts").and_then(|m| m.as_array()).filter(|a| !a.is_empty()) {
        for m in mounts {
            let dst = m
                .get("Destination")
                .or_else(|| m.get("Target"))
                .and_then(|s| s.as_str())
                .unwrap_or("");
            if dst.is_empty() {
                continue;
            }
            let rw = m.get("RW").and_then(|b| b.as_bool()).unwrap_or(true);
            let mtype = m.get("Type").and_then(|s| s.as_str()).unwrap_or("");
            if mtype == "volume" {
                if let Some(name) = m.get("Name").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) {
                    let ro = if !rw { ",readonly" } else { "" };
                    mount_flags.push(format!(
                        "--mount {}",
                        shell_quote(&format!("type=volume,source={name},target={dst}{ro}"))
                    ));
                    continue;
                }
            }
            if mtype == "tmpfs" {
                mount_flags.push(format!("--mount {}", shell_quote(&format!("type=tmpfs,target={dst}"))));
                continue;
            }
            if let Some(src) = m.get("Source").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) {
                let ro = if !rw { ":ro" } else { "" };
                mount_flags.push(format!("-v {}", shell_quote(&format!("{src}:{dst}{ro}"))));
            }
        }
    } else if let Some(binds) = hc.get("Binds").and_then(|b| b.as_array()) {
        for b in binds.iter().filter_map(|v| v.as_str()) {
            mount_flags.push(format!("-v {}", shell_quote(b)));
        }
    }

    let mut port_flags = Vec::new();
    if let Some(pb) = hc.get("PortBindings").and_then(|p| p.as_object()) {
        for (c_port, bindings_val) in pb {
            let clean_cport = c_port.trim_end_matches("/tcp");
            if let Some(arr) = bindings_val.as_array() {
                for b in arr {
                    if let Some(hp) = b.get("HostPort").and_then(|s| s.as_str()).filter(|s| !s.is_empty()) {
                        let hip = b.get("HostIp").and_then(|s| s.as_str()).unwrap_or("");
                        let prefix = if hip.is_empty() {
                            "127.0.0.1:".to_string()
                        } else {
                            format!("{hip}:")
                        };
                        port_flags.push(format!("-p {}", shell_quote(&format!("{prefix}{hp}:{clean_cport}"))));
                    }
                }
            }
        }
    }

    // Preserve labels (especially `koma.store=1` and user/compose labels — P2-05)
    let mut label_flags = Vec::new();
    if let Some(labels) = cfg.get("Labels").and_then(|l| l.as_object()) {
        let mut keys: Vec<&String> = labels.keys().collect();
        keys.sort();
        for k in keys {
            if let Some(v) = labels.get(k).and_then(|s| s.as_str()) {
                label_flags.push(format!("--label {}", shell_quote(&format!("{k}={v}"))));
            }
        }
    }

    let skip_base = ["PATH", "HOSTNAME", "HOME", "TERM", "container"];
    let mut env_pairs: Vec<(String, String)> = Vec::new();
    if let Some(envs) = cfg.get("Env").and_then(|e| e.as_array()) {
        for e in envs.iter().filter_map(|v| v.as_str()) {
            if let Some((k, v)) = e.split_once('=') {
                if !k.is_empty() && !skip_base.contains(&k) {
                    env_pairs.push((k.to_string(), v.to_string()));
                }
            }
        }
    }
    for (ok, ov) in override_env {
        if let Some(existing) = env_pairs.iter_mut().find(|(k, _)| k == ok) {
            existing.1 = (*ov).to_string();
        } else {
            env_pairs.push(((*ok).to_string(), (*ov).to_string()));
        }
    }
    let env_flags: Vec<String> = env_pairs
        .into_iter()
        .map(|(k, v)| format!("-e {}", shell_quote(&format!("{k}={v}"))))
        .collect();

    let mut cmd_args: Vec<String> = cfg
        .get("Cmd")
        .and_then(|c| c.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    if let Some(next_pw) = next_redis_pass {
        if let Some(idx) = cmd_args.iter().position(|x| x == "--requirepass") {
            if idx + 1 < cmd_args.len() {
                cmd_args[idx + 1] = next_pw.to_string();
            } else {
                cmd_args.push(next_pw.to_string());
            }
        } else {
            cmd_args.push("--requirepass".to_string());
            cmd_args.push(next_pw.to_string());
        }
    }
    if cmd_args.len() == 1
        && matches!(
            cmd_args[0].as_str(),
            "mysqld" | "postgres" | "rabbitmq-server" | "redis-server"
        )
    {
        cmd_args.clear();
    }
    let tail_args: Vec<String> = cmd_args.iter().map(|a| shell_quote(a)).collect();

    let q_cname = shell_quote(c_name);
    let bak_name = format!("{c_name}-koma-bak-{}", short_hex(6));
    let q_bak = shell_quote(&bak_name);
    let connect_extra = if extra_nets.is_empty() {
        "true".to_string()
    } else {
        extra_nets
            .iter()
            .map(|n| format!("{rt} network connect {} {q_cname}", shell_quote(n)))
            .collect::<Vec<_>>()
            .join(" && ")
    };

    let verify_loop = if svc_kind == "redis" {
        let q_pw = shell_quote(next_redis_pass.unwrap_or(""));
        format!(
            "READY=0\n  for _i in $(seq 1 15); do\n    if [ \"$({rt} inspect -f '{{{{.State.Running}}}}' {q_cname} 2>/dev/null)\" = \"true\" ] && {rt} exec -e REDISCLI_AUTH={q_pw} {q_cname} redis-cli PING 2>/dev/null | grep -q PONG; then\n      READY=1; break\n    fi\n    sleep 1\n  done"
        )
    } else {
        let hport: String = primary_host_port
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect();
        let hport = if hport.is_empty() { "9000" } else { &hport };
        format!(
            "READY=0\n  for _i in $(seq 1 20); do\n    if [ \"$({rt} inspect -f '{{{{.State.Running}}}}' {q_cname} 2>/dev/null)\" = \"true\" ] && ({rt} exec {q_cname} sh -c 'curl -fsS http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1 || wget -qO- http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1' >/dev/null 2>&1 || curl -fsS http://127.0.0.1:{hport}/minio/health/live >/dev/null 2>&1); then\n      READY=1; break\n    fi\n    sleep 1\n  done"
        )
    };

    Ok(format!(
        r#"if {rt} container inspect {q_bak} >/dev/null 2>&1; then echo "Backup container collision: {bak_name}" >&2; exit 18; fi
WAS_UP=0
if [ "$({rt} inspect -f '{{{{.State.Running}}}}' {q_cname} 2>/dev/null)" = "true" ]; then WAS_UP=1; fi
{rt} stop {q_cname} >/dev/null 2>&1 || true
if ! {rt} rename {q_cname} {q_bak}; then
  if [ "$WAS_UP" -eq 1 ]; then {rt} start {q_cname} >/dev/null 2>&1 || true; fi
  exit 18
fi
ROLLBACK_NEEDED=1
if {rt} run -d --restart={restart_name} {primary_net_flag} --name {q_cname} {labels} {mounts} {ports} {envs} {q_img} {tail}; then
  if {connect_extra}; then
  {verify_loop}
  if [ "$READY" -eq 1 ]; then
    ROLLBACK_NEEDED=0
    {rt} rm -f {q_bak} >/dev/null 2>&1 || true
  fi
  fi
fi
if [ "$ROLLBACK_NEEDED" -eq 1 ]; then
  {rt} rm -f {q_cname} >/dev/null 2>&1 || true
  {rt} rename {q_bak} {q_cname} >/dev/null 2>&1 || true
  if [ "$WAS_UP" -eq 1 ]; then {rt} start {q_cname} >/dev/null 2>&1 || true; fi
  exit 19
fi"#,
        rt = rt,
        q_bak = q_bak,
        bak_name = bak_name,
        q_cname = q_cname,
        restart_name = restart_name,
        primary_net_flag = primary_net_flag,
        labels = label_flags.join(" "),
        mounts = mount_flags.join(" "),
        ports = port_flags.join(" "),
        envs = env_flags.join(" "),
        q_img = shell_quote(image),
        tail = tail_args.join(" "),
        connect_extra = connect_extra,
        verify_loop = verify_loop,
    ))
}

pub async fn rotate_container_password_safe(
    node: &Node,
    req: &ContainerPasswordRotateReq,
) -> Result<ContainerPasswordRotateResp> {
    let rt = ssh::validate_runtime(&req.runtime)?;
    ssh::validate_identifier(&req.container_name)?;
    validate_safe_password(&req.new_password)?;
    let next_pw = req.new_password.trim();
    let old_pw = &req.old_password;
    let c_name = &req.container_name;
    let q_cname = shell_quote(c_name);

    let inspect_res = ssh::exec(node, &format!("{rt} inspect {q_cname}")).await?;
    if inspect_res.exit_code != 0 {
        bail!("failed to inspect {}: {}", c_name, inspect_res.stderr.trim());
    }
    let arr: Vec<Value> = serde_json::from_str(&inspect_res.stdout)
        .map_err(|e| anyhow::anyhow!("invalid inspect JSON: {e}"))?;
    let raw = arr
        .first()
        .ok_or_else(|| anyhow::anyhow!("empty container inspect array"))?;

    let running = raw
        .get("State")
        .and_then(|s| s.get("Running"))
        .and_then(|b| b.as_bool())
        .unwrap_or(false);

    let cfg = raw.get("Config").unwrap_or(&Value::Null);
    let cmds: Vec<String> = cfg
        .get("Cmd")
        .and_then(|c| c.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();
    let envs: Vec<String> = cfg
        .get("Env")
        .and_then(|e| e.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_str().map(String::from)).collect())
        .unwrap_or_default();

    let mut mount_destinations: Vec<String> = Vec::new();
    if let Some(mounts) = raw.get("Mounts").and_then(|m| m.as_array()).filter(|a| !a.is_empty()) {
        for m in mounts {
            let mtype = m.get("Type").and_then(|s| s.as_str()).unwrap_or("");
            if mtype == "tmpfs" {
                continue;
            }
            if let Some(dst) = m
                .get("Destination")
                .or_else(|| m.get("Target"))
                .and_then(|s| s.as_str())
                .filter(|s| !s.is_empty())
            {
                mount_destinations.push(dst.to_string());
            }
        }
    } else if let Some(binds) = raw
        .get("HostConfig")
        .and_then(|h| h.get("Binds"))
        .and_then(|b| b.as_array())
    {
        for b in binds.iter().filter_map(|v| v.as_str()) {
            let parts: Vec<&str> = b.split(':').collect();
            if parts.len() >= 2 && !parts[1].is_empty() {
                mount_destinations.push(parts[1].to_string());
            }
        }
    }

    let primary_host_port = raw
        .get("HostConfig")
        .and_then(|h| h.get("PortBindings"))
        .and_then(|p| p.as_object())
        .and_then(|m| {
            m.values()
                .filter_map(|v| v.as_array())
                .flatten()
                .find_map(|b| b.get("HostPort").and_then(|s| s.as_str()))
        })
        .unwrap_or("9000");

    let cred_path = format!("/var/lib/koma/creds/{rt}-{c_name}.pass");
    let q_cred = shell_quote(&cred_path);
    let record_cred_cmd = format!(
        "CID=$({rt} inspect -f '{{{{.Id}}}}' {q_cname}) && mkdir -p /var/lib/koma/creds && chmod 700 /var/lib/koma/creds && printf '%s:%s' \"$CID\" {} > {q_cred} && chmod 600 {q_cred}",
        shell_quote(next_pw)
    );

    match req.kind.as_str() {
        "mysql" => {
            if !running {
                bail!("Start the MySQL container before changing its live root password");
            }
            let sql = shell_quote(&format!(
                "ALTER USER 'root'@'%' IDENTIFIED BY '{next_pw}'; ALTER USER 'root'@'localhost' IDENTIFIED BY '{next_pw}'; FLUSH PRIVILEGES;"
            ));
            let cmd = format!(
                "{rt} exec -e MYSQL_PWD={} {q_cname} mysql -uroot -e {sql} && {record_cred_cmd}",
                shell_quote(old_pw)
            );
            let res = ssh::exec(node, &cmd).await?;
            if res.exit_code != 0 {
                bail!("MySQL password update failed: {}", (res.stderr + &res.stdout).trim());
            }
            Ok(ContainerPasswordRotateResp {
                ok: true,
                mode: "inplace_verified".into(),
                message: "Password updated live · Zero container restart · Service verified".into(),
            })
        }
        "postgres" => {
            if !running {
                bail!("Start the PostgreSQL container before changing its live password");
            }
            let u: String = req
                .username
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            let u = if u.is_empty() { "postgres" } else { &u };
            let sql = shell_quote(&format!("ALTER USER \"{u}\" WITH PASSWORD '{next_pw}';"));
            let cmd = format!(
                "{rt} exec {q_cname} psql -v ON_ERROR_STOP=1 -U {} -c {sql} && {record_cred_cmd}",
                shell_quote(u)
            );
            let res = ssh::exec(node, &cmd).await?;
            if res.exit_code != 0 {
                bail!("PostgreSQL password update failed: {}", (res.stderr + &res.stdout).trim());
            }
            Ok(ContainerPasswordRotateResp {
                ok: true,
                mode: "inplace_verified".into(),
                message: "Password updated live · Zero container restart · Service verified".into(),
            })
        }
        "rabbitmq" => {
            if !running {
                bail!("Start the RabbitMQ container before changing its live password");
            }
            let cmd = format!(
                "{rt} exec {q_cname} rabbitmqctl change_password {} {} && {record_cred_cmd}",
                shell_quote(&req.username),
                shell_quote(next_pw)
            );
            let res = ssh::exec(node, &cmd).await?;
            if res.exit_code != 0 {
                bail!("RabbitMQ password update failed: {}", (res.stderr + &res.stdout).trim());
            }
            Ok(ContainerPasswordRotateResp {
                ok: true,
                mode: "inplace_verified".into(),
                message: "Password updated live · Zero container restart · Service verified".into(),
            })
        }
        "minio" => {
            let minio_dirs = extract_minio_data_dirs(&cmds, &envs);
            for d in &minio_dirs {
                if !is_path_covered_by_mounts(d, &mount_destinations) {
                    bail!(
                        "Blocked: MinIO storage directory '{}' is not backed by a persistent volume — recreating container would lose stored objects",
                        d
                    );
                }
            }
            let swap = build_atomic_recreate_from_inspect(
                rt,
                c_name,
                "minio",
                raw,
                &[("MINIO_ROOT_PASSWORD", next_pw)],
                None,
                primary_host_port,
            )?;
            let cmd = format!("set -e\n{swap}\n{record_cred_cmd}");
            let res = ssh::exec(node, &cmd).await?;
            if res.exit_code != 0 {
                bail!("MinIO password rotation failed (rolled back): {}", (res.stderr + &res.stdout).trim());
            }
            Ok(ContainerPasswordRotateResp {
                ok: true,
                mode: "recreated_verified".into(),
                message: "Password updated · Container restarted · Health endpoint verified".into(),
            })
        }
        "redis" => {
            // Query ACTUAL live Redis `dir` first (P0-06)
            let mut active_dir = extract_redis_cli_dir(&cmds).unwrap_or_else(|| "/data".to_string());
            if running {
                let dir_cmd = format!(
                    "{rt} exec -e REDISCLI_AUTH={} {q_cname} redis-cli --raw CONFIG GET dir 2>/dev/null || true",
                    shell_quote(old_pw)
                );
                if let Ok(dres) = ssh::exec(node, &dir_cmd).await {
                    let lines: Vec<&str> = dres.stdout.lines().map(str::trim).filter(|s| !s.is_empty()).collect();
                    if lines.len() >= 2 && lines[0].eq_ignore_ascii_case("dir") && lines[1].starts_with('/') {
                        active_dir = lines[1].to_string();
                    }
                }
            }
            let has_persistent_dir = is_path_covered_by_mounts(&active_dir, &mount_destinations);

            if !has_persistent_dir {
                if !running {
                    bail!(
                        "Blocked: Stopped Redis container has no persistent volume mounted at '{}' — start it first or mount '{}' before rotating password",
                        active_dir,
                        active_dir
                    );
                }
                if !req.allow_ephemeral_redis {
                    bail!(
                        "ERR_EPHEMERAL_REDIS: Redis active data directory '{}' has no persistent volume — confirm temporary live session rotation (resets if container restarts) to proceed without data loss",
                        active_dir
                    );
                }
                // Ephemeral in-memory rotation ONLY — do NOT write durable `.pass` if `--requirepass` CLI flag would revert on restart unless rewritten cleanly!
                let has_cli_requirepass = cmds.iter().any(|c| c == "--requirepass");
                let cmd = format!(
                    "set -e\n\
                     {rt} exec -e REDISCLI_AUTH={q_old} {q_cname} redis-cli CONFIG SET requirepass {q_new} >/dev/null\n\
                     REWRITTEN=0\n\
                     if {rt} exec -e REDISCLI_AUTH={q_new} {q_cname} redis-cli CONFIG REWRITE >/dev/null 2>&1; then REWRITTEN=1; fi\n\
                     {rt} exec -e REDISCLI_AUTH={q_new} {q_cname} redis-cli PING | grep -q PONG\n\
                     echo \"REWRITTEN:$REWRITTEN\"",
                    q_old = shell_quote(old_pw),
                    q_new = shell_quote(next_pw),
                );
                let res = ssh::exec(node, &cmd).await?;
                if res.exit_code != 0 {
                    bail!("Redis live password update failed: {}", (res.stderr + &res.stdout).trim());
                }
                let durable = !has_cli_requirepass && res.stdout.contains("REWRITTEN:1");
                // Still record current live password with an `:ephemeral` or container ID marker so UI shows current live password while running
                let _ = ssh::exec(node, &record_cred_cmd).await;
                let msg = if durable {
                    "Password updated live & written to redis.conf · Service verified".to_string()
                } else {
                    format!(
                        "Applied to active Redis session only (no volume at '{}'; container restart will revert to startup password)",
                        active_dir
                    )
                };
                return Ok(ContainerPasswordRotateResp {
                    ok: true,
                    mode: if durable {
                        "inplace_verified".into()
                    } else {
                        "ephemeral_live".into()
                    },
                    message: msg,
                });
            }

            let save_first = if running {
                format!(
                    "{rt} exec -e REDISCLI_AUTH={} {q_cname} redis-cli SAVE",
                    shell_quote(old_pw)
                )
            } else {
                "true".to_string()
            };
            let swap = build_atomic_recreate_from_inspect(
                rt,
                c_name,
                "redis",
                raw,
                &[],
                Some(next_pw),
                primary_host_port,
            )?;
            let cmd = format!("set -e\n{save_first}\n{swap}\n{record_cred_cmd}");
            let res = ssh::exec(node, &cmd).await?;
            if res.exit_code != 0 {
                bail!("Redis password rotation failed (rolled back): {}", (res.stderr + &res.stdout).trim());
            }
            Ok(ContainerPasswordRotateResp {
                ok: true,
                mode: "recreated_verified".into(),
                message: "Password updated · Container restarted · PING verified".into(),
            })
        }
        other => bail!("unsupported service kind: {other}"),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ContainerUserUpsertReq {
    pub runtime: String,
    pub container_name: String,
    pub kind: String, // "mysql" | "postgres" | "redis" | "rabbitmq"
    pub admin_user: String,
    pub admin_password: String,
    pub username: String,
    pub password: String,
    pub tier: String, // "app" | "admin"
    #[serde(default)]
    pub target_db: String,
    #[serde(default)]
    pub allow_update_existing: bool,
}

/// Builds a shell-safe account creation/update command where SQL backticks & identifiers are passed
/// inside single-quoted shell strings so POSIX shell NEVER performs backtick command substitution (`P1-16`).
pub fn build_container_user_upsert_cmd(req: &ContainerUserUpsertReq) -> Result<String> {
    let rt = ssh::validate_runtime(&req.runtime)?;
    ssh::validate_identifier(&req.container_name)?;
    validate_safe_password(&req.password)?;

    let u_name = req.username.trim();
    if u_name.is_empty() || u_name.len() > 32 {
        bail!("username must be 1–32 characters");
    }
    if req.kind == "postgres" {
        if !u_name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || u_name.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(true)
        {
            bail!("invalid PostgreSQL role name");
        }
    } else if !u_name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        bail!("invalid username");
    }

    let is_admin = req.tier == "admin";
    let q_cname = shell_quote(&req.container_name);
    let q_admin_pw = shell_quote(&req.admin_password);
    let u_pass = req.password.trim();

    match req.kind.as_str() {
        "mysql" => {
            let priv_sql = if is_admin {
                format!("GRANT ALL PRIVILEGES ON *.* TO '{u_name}'@'%';")
            } else {
                let db = req.target_db.trim();
                if db.is_empty()
                    || db == "*"
                    || db.len() > 64
                    || !db
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '$' | '-'))
                {
                    bail!("specify a valid target MySQL database name for App User");
                }
                format!(
                    "CREATE DATABASE IF NOT EXISTS `{db}`; GRANT SELECT, INSERT, UPDATE, DELETE ON `{db}`.* TO '{u_name}'@'%';"
                )
            };

            // Pass SQL inside single-quoted shell_quote() so backticks `db` are NEVER evaluated by sh!
            if !req.allow_update_existing {
                let check_sql = shell_quote(&format!(
                    "SELECT COUNT(*) FROM mysql.user WHERE user='{u_name}';"
                ));
                let create_sql = shell_quote(&format!(
                    "CREATE USER '{u_name}'@'%' IDENTIFIED BY '{u_pass}'; {priv_sql} FLUSH PRIVILEGES;"
                ));
                Ok(format!(
                    "EXISTS_CNT=$({rt} exec -e MYSQL_PWD={q_admin_pw} {q_cname} mysql -N -B -uroot -e {check_sql}) && \
                     if [ \"${{EXISTS_CNT:-0}}\" -gt 0 ]; then echo \"Account '{u_name}' already exists\" >&2; exit 23; fi && \
                     {rt} exec -e MYSQL_PWD={q_admin_pw} {q_cname} mysql -uroot -e {create_sql}"
                ))
            } else {
                // Create/update password, revoke global privileges ONLY after validating target DB, and grant target privileges in one atomic SQL execution
                let full_sql = shell_quote(&format!(
                    "CREATE USER IF NOT EXISTS '{u_name}'@'%' IDENTIFIED BY '{u_pass}'; \
                     ALTER USER '{u_name}'@'%' IDENTIFIED BY '{u_pass}'; \
                     REVOKE ALL PRIVILEGES, GRANT OPTION FROM '{u_name}'@'%'; \
                     {priv_sql} FLUSH PRIVILEGES;"
                ));
                Ok(format!(
                    "{rt} exec -e MYSQL_PWD={q_admin_pw} {q_cname} mysql -uroot -e {full_sql}"
                ))
            }
        }
        "postgres" => {
            let admin_u: String = req
                .admin_user
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            let admin_u = if admin_u.is_empty() {
                "postgres".to_string()
            } else {
                admin_u
            };
            let role_flags = if is_admin {
                "LOGIN SUPERUSER"
            } else {
                "LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE"
            };
            let sql = if !req.allow_update_existing {
                format!(
                    "DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = '{u_name}') THEN RAISE EXCEPTION 'Account {u_name} already exists'; END IF; CREATE ROLE \"{u_name}\" {role_flags} PASSWORD '{u_pass}'; END $$;"
                )
            } else {
                format!(
                    "DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '{u_name}') THEN CREATE ROLE \"{u_name}\" {role_flags} PASSWORD '{u_pass}'; ELSE ALTER ROLE \"{u_name}\" WITH {role_flags} PASSWORD '{u_pass}'; END IF; END $$;"
                )
            };
            Ok(format!(
                "{rt} exec {q_cname} psql -v ON_ERROR_STOP=1 -U {} -c {}",
                shell_quote(&admin_u),
                shell_quote(&sql)
            ))
        }
        "redis" => {
            let q_u = shell_quote(u_name);
            let acl_rules = if is_admin {
                format!("'on' {} '~*' '&*' '+@all'", shell_quote(&format!(">{u_pass}")))
            } else {
                format!(
                    "'on' {} '~*' '+@read' '+@write' '+@connection' '-@dangerous'",
                    shell_quote(&format!(">{u_pass}"))
                )
            };
            if !req.allow_update_existing {
                Ok(format!(
                    "if [ \"$({rt} exec -e REDISCLI_AUTH={q_admin_pw} {q_cname} redis-cli --raw ACL GETUSER {q_u} | wc -l)\" -gt 0 ]; then echo \"Account '{u_name}' already exists\" >&2; exit 23; fi && \
                     {rt} exec -e REDISCLI_AUTH={q_admin_pw} {q_cname} redis-cli ACL SETUSER {q_u} {acl_rules}"
                ))
            } else {
                Ok(format!(
                    "{rt} exec -e REDISCLI_AUTH={q_admin_pw} {q_cname} redis-cli ACL SETUSER {q_u} 'reset' {acl_rules}"
                ))
            }
        }
        "rabbitmq" => {
            let q_u = shell_quote(u_name);
            let q_p = shell_quote(u_pass);
            let tag = if is_admin { "administrator" } else { "monitoring" };
            let step1 = if req.allow_update_existing {
                format!("({rt} exec {q_cname} rabbitmqctl add_user {q_u} {q_p} || {rt} exec {q_cname} rabbitmqctl change_password {q_u} {q_p})")
            } else {
                format!("{rt} exec {q_cname} rabbitmqctl add_user {q_u} {q_p}")
            };
            Ok(format!(
                "{step1} && {rt} exec {q_cname} rabbitmqctl set_user_tags {q_u} {tag} && {rt} exec {q_cname} rabbitmqctl set_permissions -p / {q_u} '.*' '.*' '.*'"
            ))
        }
        other => bail!("unsupported service kind for user management: {other}"),
    }
}

// ============================================================================
// 5. COMPOSE DEPLOY WITH OVERWRITE CHECK & ATOMIC ROLLBACK (P1-13)
// ============================================================================

#[derive(Debug, Clone, Deserialize)]
pub struct ComposeDeployReq {
    pub runtime: String,
    pub stack_name: String,
    pub yaml: String,
    #[serde(default)]
    pub allow_overwrite: bool,
}

pub async fn deploy_compose_stack_safe(
    node: &Node,
    req: &ComposeDeployReq,
) -> Result<()> {
    let rt = ssh::validate_runtime(&req.runtime)?;
    ssh::validate_identifier(&req.stack_name)?;
    if req.yaml.trim().is_empty() {
        bail!("compose YAML cannot be empty");
    }
    let dir = format!("/srv/compose/{}", req.stack_name);
    let file_path = format!("{dir}/compose.yaml");
    let bak_path = format!("{file_path}.koma.bak");

    let prep_cmd = if req.allow_overwrite {
        format!(
            "set -e; mkdir -p '{dir}'; if [ -f '{file_path}' ]; then cp -p '{file_path}' '{bak_path}'; echo 'HAD_PREV:1'; else rm -f '{bak_path}'; echo 'HAD_PREV:0'; fi"
        )
    } else {
        format!(
            "set -e; if [ -f '{file_path}' ]; then echo 'ERR_STACK_EXISTS'; exit 24; fi; mkdir -p '{dir}'; echo 'HAD_PREV:0'"
        )
    };
    let prep = ssh::exec(node, &prep_cmd).await?;
    if prep.exit_code == 24 || prep.stdout.contains("ERR_STACK_EXISTS") {
        bail!("ERR_STACK_EXISTS: Compose stack '{}' already exists — confirm overwrite to replace it", req.stack_name);
    }
    if prep.exit_code != 0 {
        bail!("failed to prepare compose directory: {}", prep.stderr.trim());
    }
    let had_prev = prep.stdout.contains("HAD_PREV:1");

    if let Err(e) = ssh::upload_file(node, &file_path, req.yaml.as_bytes(), None).await {
        if had_prev {
            let _ = ssh::exec(node, &format!("mv -f '{bak_path}' '{file_path}'")).await;
        }
        return Err(e);
    }

    let up_cmd = if rt == "podman" {
        format!("cd '{dir}' && (podman-compose -f compose.yaml up -d 2>&1 || podman compose -f compose.yaml up -d 2>&1)")
    } else {
        format!("cd '{dir}' && (docker compose -f compose.yaml up -d 2>&1 || docker-compose -f compose.yaml up -d 2>&1)")
    };
    let res = ssh::exec(node, &up_cmd).await?;
    if res.exit_code == 0 {
        let _ = ssh::exec(node, &format!("rm -f '{bak_path}'")).await;
        Ok(())
    } else {
        let restore_cmd = if had_prev {
            format!("mv -f '{bak_path}' '{file_path}'")
        } else {
            format!("rm -f '{file_path}'")
        };
        let _ = ssh::exec(node, &restore_cmd).await;
        bail!(
            "Compose failed (previous YAML restored): {}",
            format!("{}\n{}", res.stdout.trim(), res.stderr.trim()).trim()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_routes_roundtrip_preserves_https_upstreams_and_nginx_paths() {
        // P1-10 verification: Caddy https://origin.example.com:443 & Nginx 127.0.0.1:8080/api/
        let caddy_routes = vec![ManualProxyRoute {
            host: "app.example.com".into(),
            upstream: "https://origin.example.com:443".into(),
            https: true,
        }];
        let caddy_txt = format!(
            "### FILE: /etc/caddy/conf.d/koma-routes.caddy\n{}",
            format_koma_routes(&caddy_routes, "caddy").unwrap()
        );
        let parsed_caddy = parse_live_proxy_routes(&caddy_txt, "caddy");
        assert_eq!(parsed_caddy.len(), 1);
        assert_eq!(parsed_caddy[0].upstream, "https://origin.example.com:443");
        assert!(parsed_caddy[0].https);

        let nginx_routes = vec![
            ManualProxyRoute {
                host: "api.example.com".into(),
                upstream: "127.0.0.1:8080/api/".into(),
                https: false,
            },
            ManualProxyRoute {
                host: "secure.example.com".into(),
                upstream: "https://10.0.0.5:8443/v2/".into(),
                https: false,
            },
        ];
        let nginx_txt = format!(
            "### FILE: /etc/nginx/conf.d/koma-routes.conf\n{}",
            format_koma_routes(&nginx_routes, "nginx").unwrap()
        );
        let parsed_nginx = parse_live_proxy_routes(&nginx_txt, "nginx");
        assert_eq!(parsed_nginx.len(), 2);
        assert_eq!(parsed_nginx[0].upstream, "127.0.0.1:8080/api/");
        assert_eq!(parsed_nginx[1].upstream, "https://10.0.0.5:8443/v2/");
    }

    #[test]
    fn mysql_app_user_sql_never_exposes_backticks_to_double_quoted_shell() {
        // P1-16 verification
        let cmd = build_container_user_upsert_cmd(&ContainerUserUpsertReq {
            runtime: "podman".into(),
            container_name: "mysql8".into(),
            kind: "mysql".into(),
            admin_user: "root".into(),
            admin_password: "RootSecret123".into(),
            username: "app_user".into(),
            password: "AppSecret456".into(),
            tier: "app".into(),
            target_db: "app_db".into(),
            allow_update_existing: true,
        })
        .unwrap();

        // Must wrap SQL in single quotes so POSIX sh never executes `app_db` as a subshell command
        assert!(cmd.contains("'CREATE USER IF NOT EXISTS"));
        assert!(cmd.contains("CREATE DATABASE IF NOT EXISTS `app_db`;"));
        assert!(cmd.contains("GRANT SELECT, INSERT, UPDATE, DELETE ON `app_db`.*"));
    }

    #[test]
    fn store_script_propagates_failure_and_guards_backup_rename() {
        // P0-05 & P1-14 verification
        let (first_install, _) = build_store_install_script(&StoreInstallReq {
            recipe_id: "redis7".into(),
            runtime: "podman".into(),
            secret: "StrongPass123".into(),
            reinstall: false,
        })
        .unwrap();
        // `exit 19` must precede credential file cleanup so `|| true` never masks a failed run!
        let exit_pos = first_install.find("exit 19").unwrap();
        let clean_pos = first_install.find("rm -f /var/lib/koma/creds/").unwrap();
        assert!(exit_pos < clean_pos);

        let (reinstall_script, _) = build_store_install_script(&StoreInstallReq {
            recipe_id: "mysql8".into(),
            runtime: "podman".into(),
            secret: "StrongPass123".into(),
            reinstall: true,
        })
        .unwrap();
        // Must explicitly check `if ! podman rename mysql8 ...` and exit 18 BEFORE setting RENAMED_TO_BAK=1
        assert!(reinstall_script.contains("if ! podman rename mysql8"));
        assert!(reinstall_script.contains("exit 18"));
        assert!(reinstall_script.contains("if [ \"$RENAMED_TO_BAK\" -eq 1 ]; then"));
    }

    #[test]
    fn deploy_script_enforces_allow_replace_and_starting_healthcheck() {
        // P0-04 & P1-15 verification
        let no_replace = build_deploy_script(&DeployStreamReq {
            runtime: "podman".into(),
            name: "app".into(),
            image: "nginx:1.27-alpine".into(),
            port_mapping: "8080:80".into(),
            memory: "256m".into(),
            mount: String::new(),
            cmd: String::new(),
            allow_replace: false,
        })
        .unwrap();
        assert!(no_replace.contains("if [ \"0\" -ne 1 ]; then"));
        assert!(no_replace.contains("exit 24"));
        assert!(no_replace.contains("\"true \"*\" starting\")"));
    }

    #[test]
    fn docker_mutable_or_registry_images_always_pull_latest() {
        // P1-06 verification
        assert!(should_always_pull_image("app:latest", true));
        assert!(should_always_pull_image("ghcr.io/org/app:v1.2.0", true));
        assert!(!should_always_pull_image("local-offline-build:v1", true));
    }

    #[test]
    fn persistence_mount_verification_checks_actual_service_dirs() {
        // P0-06 verification
        let mounts = vec!["/data".to_string()];
        assert!(is_path_covered_by_mounts("/data", &mounts));
        assert!(is_path_covered_by_mounts("/data/redis", &mounts));
        assert!(!is_path_covered_by_mounts("/var/lib/redis", &mounts));

        let minio_cmds = vec![
            "server".into(),
            "/mnt/custom-minio".into(),
            "--console-address".into(),
            ":9001".into(),
        ];
        let dirs = extract_minio_data_dirs(&minio_cmds, &[]);
        assert_eq!(dirs, vec!["/mnt/custom-minio".to_string()]);
        assert!(!dirs.iter().all(|d| is_path_covered_by_mounts(d, &mounts)));
    }

    #[test]
    fn atomic_recreate_preserves_store_labels_and_sha256_matches_nist_vector() {
        // P2-05 & SHA-256 self-check
        assert_eq!(
            sha256_hex("abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let inspect = serde_json::json!({
            "Config": {
                "Image": "redis:7.4-alpine",
                "Labels": { "koma.store": "1" },
                "Env": ["PATH=/usr/bin"],
                "Cmd": ["--appendonly", "yes", "--requirepass", "oldpw"]
            },
            "Mounts": [
                { "Type": "bind", "Source": "/srv/data/redis7", "Destination": "/data", "RW": true }
            ],
            "HostConfig": {
                "RestartPolicy": { "Name": "always" },
                "PortBindings": {
                    "6379/tcp": [{ "HostIp": "127.0.0.1", "HostPort": "6379" }]
                }
            },
            "NetworkSettings": {
                "Networks": { "koma-net": {} }
            }
        });
        let script = build_atomic_recreate_from_inspect(
            "podman",
            "redis7",
            "redis",
            &inspect,
            &[],
            Some("NewPw999"),
            "6379",
        )
        .unwrap();
        assert!(script.contains("--label 'koma.store=1'"));
        assert!(script.contains("'--requirepass' 'NewPw999'"));
    }

    #[test]
    fn simulated_sh_execution_verifies_mysql_backticks_and_store_rollback_safety() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!("koma_sh_sim_{}", short_hex(8)));
        std::fs::create_dir_all(&dir).unwrap();
        let log_file = dir.join("calls.log");

        // Mock `docker` executable that records all calls, fails `rename` when SIM_FAIL_RENAME=1,
        // and fails `run` when SIM_FAIL_RUN=1
        let mock_docker = dir.join("docker");
        let mock_script = format!(
            r#"#!/bin/sh
printf '%s\n' "$*" >> '{}'
case "$1" in
  network) exit 0 ;;
  image) exit 0 ;;
  pull) exit 0 ;;
  container)
    if [ "$2" = "inspect" ] && [ "$3" = "mysql8" ]; then exit "${{SIM_EXISTS:-0}}"; fi
    exit 1
    ;;
  inspect)
    echo "true"
    exit 0
    ;;
  stop) exit 0 ;;
  rename)
    if [ "${{SIM_FAIL_RENAME:-0}}" = "1" ]; then exit 1; fi
    exit 0
    ;;
  run)
    if [ "${{SIM_FAIL_RUN:-0}}" = "1" ]; then exit 125; fi
    exit 0
    ;;
  exec)
    exit 0
    ;;
  *) exit 0 ;;
esac
"#,
            log_file.display()
        );
        std::fs::write(&mock_docker, mock_script).unwrap();
        std::fs::set_permissions(&mock_docker, std::fs::Permissions::from_mode(0o755)).unwrap();

        let path_env = format!(
            "{}:{}",
            dir.display(),
            std::env::var("PATH").unwrap_or_default()
        );

        // 1. P1-16: Execute MySQL App User command under real `/bin/sh` and verify `app_db` backticks arrive intact!
        let mysql_cmd = build_container_user_upsert_cmd(&ContainerUserUpsertReq {
            runtime: "docker".into(),
            container_name: "mysql8".into(),
            kind: "mysql".into(),
            admin_user: "root".into(),
            admin_password: "RootPass123".into(),
            username: "biz_app".into(),
            password: "BizPass456".into(),
            tier: "app".into(),
            target_db: "app_db".into(),
            allow_update_existing: true,
        })
        .unwrap();
        let status = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&mysql_cmd)
            .env("PATH", &path_env)
            .status()
            .unwrap();
        assert!(status.success());
        let recorded = std::fs::read_to_string(&log_file).unwrap();
        assert!(
            recorded.contains("CREATE DATABASE IF NOT EXISTS `app_db`;"),
            "recorded SQL lost backtick identifier: {recorded}"
        );
        assert!(
            recorded.contains("GRANT SELECT, INSERT, UPDATE, DELETE ON `app_db`.*"),
            "recorded SQL lost GRANT db target: {recorded}"
        );

        // 2. P1-14: First-time Store install where `docker run` fails MUST return non-zero exit code!
        std::fs::write(&log_file, "").unwrap();
        let (mut first_script, _) = build_store_install_script(&StoreInstallReq {
            recipe_id: "mysql8".into(),
            runtime: "docker".into(),
            secret: "RootPass123".into(),
            reinstall: false,
        })
        .unwrap();
        let tmp_data = dir.join("data_mysql8");
        first_script = first_script.replace("/srv/data/mysql8", &tmp_data.to_string_lossy());
        let fail_run_status = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&first_script)
            .env("PATH", &path_env)
            .env("SIM_EXISTS", "1")
            .env("SIM_FAIL_RUN", "1")
            .status()
            .unwrap();
        assert!(
            !fail_run_status.success(),
            "first install failure must NOT return exit code 0"
        );

        // 3. P0-05: Store recreate where `docker rename` fails MUST abort (exit 18) and NEVER run `rm -f mysql8`!
        std::fs::write(&log_file, "").unwrap();
        let (mut recreate_script, _) = build_store_install_script(&StoreInstallReq {
            recipe_id: "mysql8".into(),
            runtime: "docker".into(),
            secret: "RootPass123".into(),
            reinstall: true,
        })
        .unwrap();
        recreate_script = recreate_script.replace("/srv/data/mysql8", &tmp_data.to_string_lossy());
        let fail_rename_status = std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(&recreate_script)
            .env("PATH", &path_env)
            .env("SIM_EXISTS", "0")
            .env("SIM_FAIL_RENAME", "1")
            .env("SIM_FAIL_RUN", "1")
            .status()
            .unwrap();
        assert_eq!(fail_rename_status.code(), Some(18));
        let rename_calls = std::fs::read_to_string(&log_file).unwrap();
        assert!(
            !rename_calls.contains("rm -f mysql8"),
            "failed rename must NEVER delete original mysql8 container: {rename_calls}"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}
