use crate::models::{
    AuthLogRow, ContainerInfo, DaemonRow, Node, NodeTelemetry, NodeTestResult, ProcRow, SftpEntry,
    SftpListResp, SftpReadResp, SshConfigHost,
};
use anyhow::{Context, Result, anyhow, bail};
use rand::Rng;
use std::collections::HashMap;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::{Duration, Instant};
use tokio::process::{Child, Command};

const MAX_EXEC_OUTPUT_BYTES: usize = 8 * 1024 * 1024; // 8 MiB
const MAX_EDIT_FILE_BYTES: u64 = 1024 * 1024; // 1 MiB inline text edit safety cap
const MAX_DOWNLOAD_FILE_BYTES: u64 = 100 * 1024 * 1024; // 100 MiB download cap
const MAX_DIR_ENTRIES: usize = 2000;

#[derive(Debug, Clone)]
pub struct SshExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
}

struct TunnelSlot {
    node_target: String,
    local_port: u16,
    scheme: &'static str,
    child: Child,
}

pub struct TunnelManager {
    // key: "{node_id}:{remote_port}"
    active: Mutex<HashMap<String, TunnelSlot>>,
    // Serializes concurrent tunnel launches so rapid double-clicks or multi-window opens never orphan a child (P1-31)
    launch_gate: tokio::sync::Mutex<()>,
    closing: AtomicBool,
}

impl TunnelManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
            launch_gate: tokio::sync::Mutex::new(()),
            closing: AtomicBool::new(false),
        }
    }

    pub async fn open_tunnel(&self, node: &Node, preferred_local: u16, remote_port: u16) -> Result<String> {
        verify_ssh_config_alias_target(node)?;
        let _guard = self.launch_gate.lock().await;
        let key = format!("{}:{}", node.id, remote_port);
        let target_fp = node.target_fingerprint();

        // Check existing live tunnel for this exact node + target fingerprint
        let existing = {
            let mut map = self.active.lock().unwrap();
            if let Some(slot) = map.get_mut(&key) {
                if slot.node_target == target_fp && slot.child.try_wait()?.is_none() {
                    Some((slot.local_port, slot.scheme))
                } else {
                    let _ = slot.child.start_kill();
                    map.remove(&key);
                    None
                }
            } else {
                None
            }
        };

        if let Some((port, scheme)) = existing {
            if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                return Ok(format!("{scheme}://127.0.0.1:{port}"));
            }
            let mut map = self.active.lock().unwrap();
            if let Some(mut old) = map.remove(&key) {
                let _ = old.child.start_kill();
            }
        }

        // Pick preferred_local ONLY if it is currently free on 127.0.0.1; otherwise allocate ephemeral port
        let chosen_port = if preferred_local >= 1024
            && TcpListener::bind(("127.0.0.1", preferred_local)).is_ok()
        {
            preferred_local
        } else {
            let listener =
                TcpListener::bind(("127.0.0.1", 0)).context("failed to allocate free local tunnel port")?;
            listener.local_addr()?.port()
        };

        let mut cmd = build_ssh_command_opts(node, false)?;
        // P1-22: Keep kill_on_drop(true) so if the app exits while open_tunnel is still probing TCP/TLS,
        // dropping the future automatically kills the un-registered SSH child process!
        cmd.kill_on_drop(true)
            .arg("-N")
            .arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-L")
            .arg(format!("127.0.0.1:{chosen_port}:127.0.0.1:{remote_port}"))
            .arg(ssh_destination(node))
            .stderr(std::process::Stdio::piped());

        let mut child = cmd.spawn().context("failed to spawn ssh tunnel")?;

        // Wait up to 3.0s until chosen_port actually accepts TCP connections or ssh exits
        let mut bound = false;
        for _ in 0..30 {
            if let Some(status) = child.try_wait()? {
                bail!("SSH tunnel exited immediately ({status})");
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", chosen_port)).await.is_ok() {
                bound = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }

        if !bound {
            let _ = child.kill().await;
            bail!("timed out waiting for local SSH tunnel port {chosen_port} to bind");
        }

        let scheme = detect_tunnel_scheme(chosen_port, remote_port).await;

        if self.closing.load(Ordering::SeqCst) {
            let _ = child.kill().await;
            bail!("KOMA is shutting down");
        }

        let mut map = self.active.lock().unwrap();
        if let Some(mut displaced) = map.insert(
            key,
            TunnelSlot {
                node_target: target_fp,
                local_port: chosen_port,
                scheme,
                child,
            },
        ) {
            let _ = displaced.child.start_kill();
        }
        Ok(format!("{scheme}://127.0.0.1:{chosen_port}"))
    }

    pub fn close_node_tunnels(&self, node_id: &str) {
        let prefix = format!("{node_id}:");
        let mut map = self.active.lock().unwrap();
        let keys: Vec<String> = map.keys().filter(|k| k.starts_with(&prefix)).cloned().collect();
        for k in keys {
            if let Some(mut slot) = map.remove(&k) {
                let _ = slot.child.start_kill();
            }
        }
    }

    pub fn close_all(&self) {
        self.closing.store(true, Ordering::SeqCst);
        let mut map = self.active.lock().unwrap();
        for (_, mut slot) in map.drain() {
            let _ = slot.child.start_kill();
        }
    }
}

impl Drop for TunnelManager {
    fn drop(&mut self) {
        self.close_all();
    }
}

async fn detect_tunnel_scheme(local_port: u16, remote_port: u16) -> &'static str {
    if matches!(remote_port, 443 | 6443 | 8006 | 8443 | 9443) {
        return "https";
    }
    // Fast check if local forwarded web UI requires TLS (e.g. self-signed HTTPS admin UI on custom port)
    if let Ok(out) = Command::new("/usr/bin/curl")
        .args([
            "-sS",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            "--max-time",
            "1",
            &format!("http://127.0.0.1:{local_port}/"),
        ])
        .output()
        .await
    {
        let code = String::from_utf8_lossy(&out.stdout);
        if code.trim() == "000" || code.trim() == "400" {
            if let Ok(tls_out) = Command::new("/usr/bin/curl")
                .args([
                    "-skS",
                    "-o",
                    "/dev/null",
                    "-w",
                    "%{http_code}",
                    "--max-time",
                    "1",
                    &format!("https://127.0.0.1:{local_port}/"),
                ])
                .output()
                .await
            {
                let tls_code = String::from_utf8_lossy(&tls_out.stdout);
                if tls_code.trim() != "000" && !tls_code.trim().is_empty() {
                    return "https";
                }
            }
        }
    }
    "http"
}

pub fn validate_identifier(s: &str) -> Result<()> {
    if s.is_empty()
        || s.len() > 128
        || !s
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
    {
        bail!("invalid identifier: {s}");
    }
    Ok(())
}

pub fn validate_ip(s: &str) -> Result<()> {
    if s.parse::<std::net::IpAddr>().is_err() {
        bail!("invalid IP address: {s}");
    }
    Ok(())
}

pub fn validate_runtime(rt: &str) -> Result<&'static str> {
    match rt {
        "podman" => Ok("podman"),
        "docker" => Ok("docker"),
        _ => bail!("unsupported runtime: {rt}"),
    }
}

fn control_dir() -> PathBuf {
    let dir = dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".koma")
        .join("ctl");
    let _ = std::fs::create_dir_all(&dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    dir
}

pub fn expand_tilde(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    path.to_string()
}

fn ssh_config_alias(node: &Node) -> Option<&str> {
    node.spec.strip_prefix("ssh-config:").map(str::trim).filter(|s| !s.is_empty())
}

/// Validates an `ssh-config:<alias>` node against discovered `~/.ssh/config` entries, rejecting BOTH
/// drifted targets AND vanished explicit aliases (`P1-19`, `P1-24`).
pub fn verify_alias_against_discovered(node: &Node, discovered: &[SshConfigHost]) -> Result<()> {
    let Some(alias) = ssh_config_alias(node) else {
        return Ok(());
    };
    let Some(found) = discovered.iter().find(|h| h.alias == alias) else {
        bail!(
            "~/.ssh/config alias '{}' no longer exists on disk — update or re-import host '{}' in KOMA before connecting.",
            alias,
            node.id
        );
    };
    if found.host != node.host || found.port != node.port || found.user != node.user {
        bail!(
            "~/.ssh/config alias '{}' changed on disk (stored {}@{}:{}, config now points to {}@{}:{}). Update the host in KOMA before connecting.",
            alias,
            node.user,
            node.host,
            node.port,
            found.user,
            found.host,
            found.port
        );
    }
    Ok(())
}

/// Ensures an `ssh-config:<alias>` node has not silently drifted or disappeared in `~/.ssh/config`.
pub fn verify_ssh_config_alias_target(node: &Node) -> Result<()> {
    if ssh_config_alias(node).is_none() {
        return Ok(());
    }
    let discovered = discover_ssh_config();
    verify_alias_against_discovered(node, &discovered)
}

fn ssh_destination(node: &Node) -> String {
    if let Some(alias) = ssh_config_alias(node) {
        alias.to_string()
    } else {
        format!("{}@{}", node.user, node.host)
    }
}

pub fn ssh_pty_args(node: &Node) -> Result<Vec<String>> {
    verify_ssh_config_alias_target(node)?;
    let ctl = control_dir().join("%C");
    let mut args = vec![
        "-tt".to_string(),
        "-o".to_string(),
        "BatchMode=yes".to_string(),
        "-o".to_string(),
        "ConnectTimeout=8".to_string(),
        "-o".to_string(),
        "StrictHostKeyChecking=accept-new".to_string(),
        "-o".to_string(),
        "ControlMaster=auto".to_string(),
        "-o".to_string(),
        "ControlPersist=120s".to_string(),
        "-o".to_string(),
        format!("ControlPath={}", ctl.display()),
    ];

    if ssh_config_alias(node).is_none() {
        args.push("-p".to_string());
        args.push(node.port.to_string());
    }

    let raw_key = node.key_path.trim();
    if !raw_key.is_empty() && raw_key != "agent" {
        let key = expand_tilde(raw_key);
        if !std::path::Path::new(&key).exists() {
            bail!("SSH identity file not found: {raw_key}");
        }
        args.push("-i".to_string());
        args.push(key);
        args.push("-o".to_string());
        args.push("IdentitiesOnly=yes".to_string());
    }

    args.push(ssh_destination(node));
    Ok(args)
}

fn build_ssh_command(node: &Node) -> Result<Command> {
    build_ssh_command_opts(node, true)
}

fn build_ssh_command_opts(node: &Node, multiplex: bool) -> Result<Command> {
    verify_ssh_config_alias_target(node)?;
    let mut cmd = Command::new("ssh");
    cmd.kill_on_drop(true)
        .arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg("ConnectTimeout=6")
        .arg("-o")
        .arg("ServerAliveInterval=15")
        .arg("-o")
        .arg("ServerAliveCountMax=2")
        .arg("-o")
        .arg("StrictHostKeyChecking=accept-new");

    if multiplex {
        let ctl = control_dir().join("%C");
        cmd.arg("-o")
            .arg("ControlMaster=auto")
            .arg("-o")
            .arg("ControlPersist=120s")
            .arg("-o")
            .arg(format!("ControlPath={}", ctl.display()));
    } else {
        cmd.arg("-o")
            .arg("ControlMaster=no")
            .arg("-o")
            .arg("ControlPath=none");
    }

    if ssh_config_alias(node).is_none() {
        cmd.arg("-p").arg(node.port.to_string());
    }

    let raw_key = node.key_path.trim();
    if !raw_key.is_empty() && raw_key != "agent" {
        let key = expand_tilde(raw_key);
        if !std::path::Path::new(&key).exists() {
            bail!("SSH identity file not found: {raw_key}");
        }
        cmd.arg("-i").arg(key).arg("-o").arg("IdentitiesOnly=yes");
    }
    Ok(cmd)
}

pub fn shell_escape(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

pub fn build_streaming_ssh_command(node: &Node, remote_cmd: &str) -> Result<Command> {
    let mut cmd = build_ssh_command(node)?;
    cmd.arg(ssh_destination(node))
        .arg(remote_cmd)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    Ok(cmd)
}

pub async fn exec(node: &Node, remote_cmd: &str) -> Result<SshExecResult> {
    let timeout = if remote_cmd.contains("/srv/backups/")
        || remote_cmd.contains("rclone ")
        || remote_cmd.contains("tar -czf")
    {
        600
    } else if remote_cmd.contains("apt-get install")
        || remote_cmd.contains("get.docker.com")
        || remote_cmd.contains(" pull ")
        || remote_cmd.contains(" run ")
    {
        300
    } else {
        45
    };
    exec_with_timeout(node, remote_cmd, timeout).await
}

async fn read_capped_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
) -> std::io::Result<Vec<u8>> {
    use tokio::io::AsyncReadExt;
    let mut kept = Vec::with_capacity(max_bytes.min(16 * 1024));
    let mut buf = [0u8; 8192];
    loop {
        let n = reader.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        if kept.len() < max_bytes {
            let take = (max_bytes - kept.len()).min(n);
            kept.extend_from_slice(&buf[..take]);
        }
    }
    Ok(kept)
}

pub async fn exec_with_timeout(node: &Node, remote_cmd: &str, timeout_secs: u64) -> Result<SshExecResult> {
    let start = Instant::now();
    let mut cmd = build_ssh_command(node)?;
    cmd.arg(ssh_destination(node))
        .arg(remote_cmd)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    let mut child = cmd.spawn().context("failed to invoke ssh binary")?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let out_task = tokio::spawn(async move {
        match stdout {
            Some(s) => read_capped_stream(s, MAX_EXEC_OUTPUT_BYTES).await,
            None => Ok(Vec::new()),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr {
            Some(s) => read_capped_stream(s, MAX_EXEC_OUTPUT_BYTES).await,
            None => Ok(Vec::new()),
        }
    });

    let status = match tokio::time::timeout(Duration::from_secs(timeout_secs), child.wait()).await {
        Ok(res) => res.context("failed waiting for ssh process")?,
        Err(_) => {
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            bail!("SSH command timed out after {timeout_secs}s");
        }
    };

    let out_bytes = out_task.await.unwrap_or_else(|_| Ok(Vec::new())).unwrap_or_default();
    let err_bytes = err_task.await.unwrap_or_else(|_| Ok(Vec::new())).unwrap_or_default();
    let duration_ms = start.elapsed().as_millis() as u64;

    Ok(SshExecResult {
        stdout: String::from_utf8_lossy(&out_bytes).to_string(),
        stderr: String::from_utf8_lossy(&err_bytes).to_string(),
        exit_code: status.code().unwrap_or(-1),
        duration_ms,
    })
}

pub async fn list_dir(node: &Node, dir: &str) -> Result<SftpListResp> {
    let clean = if dir.trim().is_empty() { "/" } else { dir.trim() };
    let escaped = shell_escape(clean);
    let py_script = format!(
        r#"python3 - {escaped} << 'PY'
import os, stat, sys, time
root = sys.argv[1]
if not os.path.isdir(root):
    sys.stderr.write(f"Not a directory: {{root}}\n")
    sys.exit(2)
names = sorted(os.listdir(root))
trunc = 1 if len(names) > {MAX_DIR_ENTRIES} else 0
sys.stdout.write(f"CWD:{{os.path.abspath(root)}}\tTRUNC:{{trunc}}\n")
for name in names[:{MAX_DIR_ENTRIES}]:
    full = os.path.join(root, name)
    try:
        lst = os.lstat(full)
        mode = stat.filemode(lst.st_mode)
        is_link = stat.S_ISLNK(lst.st_mode)
        target = os.readlink(full) if is_link else ""
        is_dir = os.path.isdir(full)
        sz = lst.st_size
        mt = time.strftime("%Y-%m-%d %H:%M", time.localtime(lst.st_mtime))
    except Exception:
        mode, is_link, target, is_dir, sz, mt = "??????????", False, "", False, 0, "—"
    rec = "\x1f".join([name, "1" if is_dir else "0", "1" if is_link else "0", target, mode, str(sz), mt])
    sys.stdout.write(rec + "\x00")
PY"#
    );

    let res = exec(node, &py_script).await?;
    if res.exit_code != 0 {
        // Fallback when python3 is absent: GNU find -printf with NUL records
        return list_dir_fallback(node, clean).await;
    }

    parse_nul_dir_output(clean, &res.stdout)
}

async fn list_dir_fallback(node: &Node, clean: &str) -> Result<SftpListResp> {
    let esc = shell_escape(clean);
    let cmd = format!(
        "cd {esc} && printf 'CWD:%s\\tTRUNC:0\\n' \"$(pwd)\" && find . -maxdepth 1 -mindepth 1 -printf '%f\\x1f%y\\x1f%M\\x1f%s\\x1f%TY-%Tm-%Td %TH:%TM\\x1f%l\\x00'"
    );
    let res = exec(node, &cmd).await?;
    if res.exit_code != 0 {
        bail!("{}", res.stderr.trim());
    }
    let mut header_split = res.stdout.splitn(2, '\n');
    let head = header_split.next().unwrap_or("");
    let body = header_split.next().unwrap_or("");
    let cwd = head
        .split('\t')
        .next()
        .and_then(|s| s.strip_prefix("CWD:"))
        .unwrap_or(clean)
        .to_string();

    let mut entries = Vec::new();
    let mut total = 0usize;
    for rec in body.split('\0') {
        if rec.is_empty() {
            continue;
        }
        total += 1;
        if entries.len() >= MAX_DIR_ENTRIES {
            continue;
        }
        let cols: Vec<&str> = rec.split('\x1f').collect();
        if cols.len() >= 6 {
            let ftype = cols[1];
            let size_bytes = cols[3].parse::<u64>().unwrap_or(0);
            entries.push(SftpEntry {
                name: cols[0].to_string(),
                is_dir: ftype == "d",
                is_symlink: ftype == "l",
                link_target: cols[5].to_string(),
                perm: cols[2].to_string(),
                size_bytes,
                size_human: human_bytes(size_bytes),
                modified: cols[4].to_string(),
            });
        }
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Ok(SftpListResp {
        cwd,
        entries,
        truncated: total > MAX_DIR_ENTRIES,
    })
}

fn parse_nul_dir_output(default_cwd: &str, raw: &str) -> Result<SftpListResp> {
    let mut parts = raw.splitn(2, '\n');
    let header = parts.next().unwrap_or("");
    let body = parts.next().unwrap_or("");

    let mut cwd = default_cwd.to_string();
    let mut truncated = false;
    for kv in header.split('\t') {
        if let Some(c) = kv.strip_prefix("CWD:") {
            cwd = c.to_string();
        } else if let Some(t) = kv.strip_prefix("TRUNC:") {
            truncated = t.trim() == "1";
        }
    }

    let mut entries = Vec::new();
    for rec in body.split('\0') {
        if rec.is_empty() {
            continue;
        }
        let cols: Vec<&str> = rec.split('\x1f').collect();
        if cols.len() >= 7 {
            let size_bytes = cols[5].parse::<u64>().unwrap_or(0);
            entries.push(SftpEntry {
                name: cols[0].to_string(),
                is_dir: cols[1] == "1",
                is_symlink: cols[2] == "1",
                link_target: cols[3].to_string(),
                perm: cols[4].to_string(),
                size_bytes,
                size_human: human_bytes(size_bytes),
                modified: cols[6].to_string(),
            });
        }
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then_with(|| a.name.cmp(&b.name)));
    Ok(SftpListResp {
        cwd,
        entries,
        truncated,
    })
}

fn human_bytes(b: u64) -> String {
    if b < 1024 {
        format!("{b}B")
    } else if b < 1024 * 1024 {
        format!("{:.1}K", b as f64 / 1024.0)
    } else if b < 1024 * 1024 * 1024 {
        format!("{:.1}M", b as f64 / (1024.0 * 1024.0))
    } else {
        format!("{:.2}G", b as f64 / (1024.0 * 1024.0 * 1024.0))
    }
}

pub async fn read_text_file(node: &Node, remote_path: &str) -> Result<SftpReadResp> {
    let esc = shell_escape(remote_path);
    let check_cmd = format!(
        "if [ ! -e {esc} ]; then echo 'ERR:NOT_FOUND'; exit 2; fi; if [ -d {esc} ]; then echo 'ERR:IS_DIR'; exit 3; fi; if [ ! -r {esc} ]; then echo 'ERR:NO_READ'; exit 4; fi; REAL=$(readlink -f {esc} 2>/dev/null || printf '%s' {esc}); printf 'REAL:%s\\nSIZE:%s\\n' \"$REAL\" \"$(wc -c < {esc})\""
    );
    let stat_res = exec(node, &check_cmd).await?;
    if stat_res.exit_code != 0 {
        let msg = stat_res.stdout.trim();
        bail!(
            "{}",
            if msg.is_empty() {
                stat_res.stderr.trim()
            } else {
                msg
            }
        );
    }
    let mut resolved_path = remote_path.to_string();
    let mut size_bytes: u64 = 0;
    for line in stat_res.stdout.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(rp) = line.strip_prefix("REAL:") {
            // Preserve exact trailing spaces in filenames (P1-12)
            if !rp.is_empty() {
                resolved_path = rp.to_string();
            }
        } else if let Some(sz) = line.strip_prefix("SIZE:") {
            size_bytes = sz.trim().parse().unwrap_or(0);
        }
    }
    if size_bytes > MAX_EDIT_FILE_BYTES {
        bail!(
            "File is {} ({} bytes), exceeding 1 MiB online editor limit — download to edit locally so it is never truncated",
            human_bytes(size_bytes),
            size_bytes
        );
    }

    let bytes = download_file(node, remote_path).await?;
    if bytes.contains(&0) {
        bail!("Binary file detected — online text editing refused to prevent corruption");
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| anyhow!("File is not valid UTF-8 — download to edit locally"))?;
    Ok(SftpReadResp {
        path: remote_path.to_string(),
        resolved_path,
        content,
        size_bytes,
    })
}

pub async fn upload_file(
    node: &Node,
    remote_path: &str,
    bytes: &[u8],
    expected_resolved: Option<&str>,
) -> Result<()> {
    use std::process::Stdio;
    use tokio::io::AsyncWriteExt;

    let nonce: u32 = rand::thread_rng().r#gen();
    let esc_dest = shell_escape(remote_path);
    let expected_len = bytes.len();
    // Do NOT `.trim()` expected_resolved so filenames ending with whitespace remain exact (P1-12)
    let verify_resolved_clause = match expected_resolved.filter(|s| !s.is_empty()) {
        Some(exp) => {
            let esc_exp = shell_escape(exp);
            format!(
                "if [ \"$REAL_DEST\" != {esc_exp} ]; then echo \"symlink target changed while editing (expected '$REAL_DEST' == {esc_exp}) — reopen file before saving\" >&2; exit 10; fi; "
            )
        }
        None => String::new(),
    };

    // Atomic upload: ALWAYS resolve canonical path across symlinked parent directories too (P1-11),
    // verify target hasn't switched mid-edit (P1-25), write sibling tmp file, verify exact byte count,
    // preserve permissions & ownership, atomic mv -f.
    let remote_script = format!(
        "set -e; if [ -e {esc_dest} ] || [ -L {esc_dest} ]; then REAL_DEST=$(readlink -f -- {esc_dest} 2>/dev/null || printf '%s' {esc_dest}); else PARENT_DIR=$(dirname -- {esc_dest}); BASE_NAME=$(basename -- {esc_dest}); REAL_PARENT=$(readlink -f -- \"$PARENT_DIR\" 2>/dev/null || printf '%s' \"$PARENT_DIR\"); REAL_DEST=\"${{REAL_PARENT%/}}/$BASE_NAME\"; fi; {verify_resolved_clause}TMP_FILE=\"${{REAL_DEST}}.koma.tmp.{nonce}\"; trap 'rm -f \"$TMP_FILE\"' EXIT; cat > \"$TMP_FILE\"; actual=$(wc -c < \"$TMP_FILE\"); if [ \"$actual\" -ne {expected_len} ]; then echo \"size mismatch: $actual vs {expected_len}\" >&2; exit 9; fi; if [ -e \"$REAL_DEST\" ]; then chmod --reference=\"$REAL_DEST\" \"$TMP_FILE\" 2>/dev/null || true; chown --reference=\"$REAL_DEST\" \"$TMP_FILE\" 2>/dev/null || true; fi; mv -f \"$TMP_FILE\" \"$REAL_DEST\"; trap - EXIT"
    );

    let mut cmd = build_ssh_command(node)?;
    cmd.arg(ssh_destination(node))
        .arg(remote_script)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().context("failed to spawn atomic ssh upload")?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(bytes).await?;
        stdin.shutdown().await?;
    }
    let out = tokio::time::timeout(Duration::from_secs(180), child.wait_with_output())
        .await
        .map_err(|_| anyhow!("upload timed out after 180s"))??;
    if !out.status.success() {
        bail!("upload failed: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    Ok(())
}

pub async fn download_file(node: &Node, remote_path: &str) -> Result<Vec<u8>> {
    let esc = shell_escape(remote_path);
    let sz_res = exec(node, &format!("wc -c < {esc}")).await?;
    if sz_res.exit_code != 0 {
        bail!("cannot read {}: {}", remote_path, sz_res.stderr.trim());
    }
    let sz: u64 = sz_res.stdout.trim().parse().unwrap_or(0);
    if sz > MAX_DOWNLOAD_FILE_BYTES {
        bail!("file size ({}) exceeds 100 MiB web download cap", human_bytes(sz));
    }

    let mut cmd = build_ssh_command(node)?;
    cmd.arg(ssh_destination(node))
        .arg(format!("cat {esc}"))
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    let mut child = cmd.spawn().context("failed to invoke ssh download")?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let cap = (MAX_DOWNLOAD_FILE_BYTES as usize) + 1;
    let out_task = tokio::spawn(async move {
        match stdout {
            Some(s) => read_capped_stream(s, cap).await,
            None => Ok(Vec::new()),
        }
    });
    let err_task = tokio::spawn(async move {
        match stderr {
            Some(s) => read_capped_stream(s, 64 * 1024).await,
            None => Ok(Vec::new()),
        }
    });
    let status = match tokio::time::timeout(Duration::from_secs(120), child.wait()).await {
        Ok(res) => res?,
        Err(_) => {
            let _ = child.kill().await;
            out_task.abort();
            err_task.abort();
            bail!("download timed out after 120s");
        }
    };
    let out_bytes = out_task.await.unwrap_or_else(|_| Ok(Vec::new()))?;
    let err_bytes = err_task.await.unwrap_or_else(|_| Ok(Vec::new())).unwrap_or_default();
    if !status.success() {
        bail!("download failed: {}", String::from_utf8_lossy(&err_bytes).trim());
    }
    if out_bytes.len() > MAX_DOWNLOAD_FILE_BYTES as usize {
        bail!("file grew beyond 100 MiB web download cap during transfer");
    }
    Ok(out_bytes)
}

pub async fn test_connection(node: &Node) -> NodeTestResult {
    match exec_with_timeout(node, "hostname && uname -r", 10).await {
        Ok(res) if res.exit_code == 0 => {
            let mut lines = res.stdout.lines();
            let hostname = lines.next().unwrap_or(&node.host).trim().to_string();
            let kernel = lines.next().unwrap_or("linux").trim().to_string();
            NodeTestResult {
                ok: true,
                latency_ms: res.duration_ms,
                hostname,
                kernel,
                error: None,
            }
        }
        Ok(res) => NodeTestResult {
            ok: false,
            latency_ms: res.duration_ms,
            hostname: String::new(),
            kernel: String::new(),
            error: Some(res.stderr.trim().to_string()),
        },
        Err(e) => NodeTestResult {
            ok: false,
            latency_ms: 0,
            hostname: String::new(),
            kernel: String::new(),
            error: Some(e.to_string()),
        },
    }
}

#[derive(Debug, Clone, Copy)]
struct CpuRaw {
    usr: u64,
    sys: u64,
    idle: u64,
    iow: u64,
}

impl CpuRaw {
    fn total(&self) -> u64 {
        self.usr + self.sys + self.idle + self.iow
    }

    fn parse_line(s: &str) -> Option<Self> {
        let v: Vec<u64> = s.split_whitespace().filter_map(|x| x.parse().ok()).collect();
        if v.len() < 5 {
            return None;
        }
        let usr = v[0] + v[1];
        let sys = v[2] + v.get(5).copied().unwrap_or(0) + v.get(6).copied().unwrap_or(0) + v.get(7).copied().unwrap_or(0);
        let idle = v[3];
        let iow = v[4];
        Some(Self { usr, sys, idle, iow })
    }

    fn delta_pcts(&self, prev: &Self) -> (f64, f64, f64, f64) {
        let dt = self.total().saturating_sub(prev.total());
        if dt == 0 {
            return (0.0, 0.0, 0.0, 0.0);
        }
        let du = self.usr.saturating_sub(prev.usr) as f64;
        let ds = self.sys.saturating_sub(prev.sys) as f64;
        let di = self.idle.saturating_sub(prev.idle) as f64;
        let dw = self.iow.saturating_sub(prev.iow) as f64;
        let total = dt as f64;
        let busy = ((total - di).max(0.0) * 100.0) / total;
        (busy, (du * 100.0) / total, (ds * 100.0) / total, (dw * 100.0) / total)
    }
}

fn cpu_sample_cache() -> &'static Mutex<HashMap<String, CpuRaw>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CpuRaw>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn offline_telemetry(node_id: &str, err: String) -> NodeTelemetry {
    NodeTelemetry {
        node_id: node_id.to_string(),
        live: false,
        os_pretty: "OFFLINE".into(),
        cores: 0,
        load_avg: "—".into(),
        cpu_pct: 0.0,
        cpu_usr: 0.0,
        cpu_sys: 0.0,
        cpu_iow: 0.0,
        mem_used_mb: 0,
        mem_total_mb: 0,
        mem_cache_mb: 0,
        net_rx_bytes: 0,
        net_tx_bytes: 0,
        disk_pct: 0,
        disk_dev: "—".into(),
        disk_used: "0".into(),
        disk_total: "0".into(),
        disk_inodes: "—".into(),
        proc_count: 0,
        tcp_count: 0,
        uptime: "OFFLINE".into(),
        processes: Vec::new(),
        ports: Vec::new(),
        daemons: Vec::new(),
        error: Some(err),
    }
}

pub async fn collect_telemetry(node: &Node) -> NodeTelemetry {
    let cache_key = format!("{}@{}", node.id, node.target_fingerprint());
    let has_prev = cpu_sample_cache().lock().unwrap().contains_key(&cache_key);

    let cpu_snippet = if has_prev {
        r#"echo "CPU_RAW:$(awk 'NR==1{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat 2>/dev/null)""#
    } else {
        r#"echo "CPU_RAW1:$(awk 'NR==1{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat 2>/dev/null)"; sleep 0.15; echo "CPU_RAW:$(awk 'NR==1{print $2,$3,$4,$5,$6,$7,$8,$9}' /proc/stat 2>/dev/null)""#
    };

    let script = format!(
        r#"SELF=$$
echo "OS:$(. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME" || uname -sr)"
echo "CORES:$(nproc 2>/dev/null || echo 1)"
echo "LOAD:$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo '0 0 0')"
{cpu_snippet}
echo "MEM:$(awk '/^(MemTotal|MemAvailable|Cached|Buffers):/{{print $1 $2}}' /proc/meminfo 2>/dev/null | tr '\n' ' ')"
echo "NET:$(awk 'NR>2 && $1 !~ /^lo:/ {{rx+=$2; tx+=$10}} END {{printf "%d %d", rx, tx}}' /proc/net/dev 2>/dev/null)"
echo "DISK:$(df -hP / 2>/dev/null | awk 'NR==2{{print $1, $3, $2, $5}}')"
echo "INODE:$(df -iP / 2>/dev/null | awk 'NR==2{{print $5}}')"
echo "TCP_COUNT:$(ss -tanH 2>/dev/null | wc -l)"
echo "UP:$(uptime -p 2>/dev/null || echo 'up')"
echo "---PROCS---"
ps -eo pid=,ppid=,etimes=,pcpu=,rss=,comm= --sort=-%cpu 2>/dev/null | awk -v s="$SELF" '
  $1 != s && $2 != s && !($3 == 0 && ($6 == "ps" || $6 == "awk")) {{
    cnt++
    if (shown < 30) {{
      shown++
      cmd = $6
      for (i = 7; i <= NF; i++) cmd = cmd "_" $i
      print $1, cmd, $4, $5
    }}
  }}
  END {{ print "PROC_COUNT:" (cnt + 0) }}
'
echo "---PORTS---"
ss -tulnH 2>/dev/null | awk '{{print $5}}' | sort -u | head -n 20
echo "---DAEMONS---"
if command -v systemctl >/dev/null 2>&1; then
  UNITS="ssh sshd systemd-journald systemd-timesyncd chrony ufw fail2ban caddy nginx podman docker cron"
  systemctl is-active $UNITS 2>/dev/null | awk -v u="$UNITS" '
    BEGIN {{ split(u, names, " ") }}
    $1 == "active" {{ print names[NR] ".service ACTIVE" }}
    $1 == "activating" || $1 == "reloading" {{ print names[NR] ".service ACTIVATING" }}
  ' || true
fi"#
    );

    match exec_with_timeout(node, &script, 15).await {
        Ok(res) if res.exit_code == 0 => parse_telemetry_with_cache(&node.id, &cache_key, &res.stdout),
        Ok(res) => offline_telemetry(&node.id, res.stderr.trim().to_string()),
        Err(e) => offline_telemetry(&node.id, e.to_string()),
    }
}

fn parse_telemetry_with_cache(node_id: &str, cache_key: &str, raw: &str) -> NodeTelemetry {
    let mut os_pretty = "Linux".to_string();
    let mut cores: u32 = 1;
    let mut load_avg = "0.00 / 0.00 / 0.00".to_string();
    let mut cpu_pct: f64 = 0.0;
    let mut cpu_usr: f64 = 0.0;
    let mut cpu_sys: f64 = 0.0;
    let mut cpu_iow: f64 = 0.0;
    let mut raw1: Option<CpuRaw> = None;
    let mut raw2: Option<CpuRaw> = None;
    let mut mem_total_kb: u64 = 0;
    let mut mem_avail_kb: u64 = 0;
    let mut mem_cache_kb: u64 = 0;
    let mut net_rx_bytes: u64 = 0;
    let mut net_tx_bytes: u64 = 0;
    let mut disk_pct: u64 = 0;
    let mut disk_dev = "/".to_string();
    let mut disk_used = "0G".to_string();
    let mut disk_total = "0G".to_string();
    let mut disk_inodes = "0%".to_string();
    let mut proc_count: u32 = 0;
    let mut tcp_count: u32 = 0;
    let mut uptime = "—".to_string();
    let mut processes = Vec::new();
    let mut ports = Vec::new();
    let mut daemons = Vec::new();
    let mut section = "";

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed == "---PROCS---" {
            section = "procs";
            continue;
        }
        if trimmed == "---PORTS---" {
            section = "ports";
            continue;
        }
        if trimmed == "---DAEMONS---" {
            section = "daemons";
            continue;
        }
        if section == "procs" {
            if let Some(pc) = trimmed.strip_prefix("PROC_COUNT:") {
                proc_count = pc.trim().parse().unwrap_or(0);
                continue;
            }
            let cols: Vec<&str> = trimmed.split_whitespace().collect();
            if cols.len() >= 4 {
                let rss_mb = cols[3].parse::<u64>().unwrap_or(0) / 1024;
                processes.push(ProcRow {
                    pid: cols[0].to_string(),
                    cmd: cols[1].to_string(),
                    cpu: format!("{}%", cols[2]),
                    rss_mb: format!("{rss_mb}M"),
                });
            }
            continue;
        }
        if section == "ports" {
            if !trimmed.is_empty() {
                ports.push(trimmed.to_string());
            }
            continue;
        }
        if section == "daemons" {
            let cols: Vec<&str> = trimmed.split_whitespace().collect();
            if cols.len() >= 2 {
                daemons.push(DaemonRow {
                    name: cols[0].to_string(),
                    status: cols[1].to_string(),
                });
            }
            continue;
        }

        if let Some(rest) = line.strip_prefix("OS:") {
            if !rest.trim().is_empty() {
                os_pretty = rest.trim().to_string();
            }
        } else if let Some(rest) = line.strip_prefix("CORES:") {
            cores = rest.trim().parse().unwrap_or(1);
        } else if let Some(rest) = line.strip_prefix("LOAD:") {
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.len() >= 3 {
                load_avg = format!("{} / {} / {}", parts[0], parts[1], parts[2]);
            }
        } else if let Some(rest) = line.strip_prefix("CPU_RAW1:") {
            raw1 = CpuRaw::parse_line(rest);
        } else if let Some(rest) = line.strip_prefix("CPU_RAW:") {
            raw2 = CpuRaw::parse_line(rest);
        } else if let Some(rest) = line.strip_prefix("CPU:") {
            let p: Vec<f64> = rest.split_whitespace().filter_map(|s| s.parse().ok()).collect();
            if p.len() >= 4 {
                cpu_pct = p[0];
                cpu_usr = p[1];
                cpu_sys = p[2];
                cpu_iow = p[3];
            }
        } else if let Some(rest) = line.strip_prefix("MEM:") {
            for tok in rest.split_whitespace() {
                if let Some(v) = tok.strip_prefix("MemTotal:") {
                    mem_total_kb = v.parse().unwrap_or(0);
                } else if let Some(v) = tok.strip_prefix("MemAvailable:") {
                    mem_avail_kb = v.parse().unwrap_or(0);
                } else if let Some(v) = tok.strip_prefix("Cached:") {
                    mem_cache_kb += v.parse::<u64>().unwrap_or(0);
                } else if let Some(v) = tok.strip_prefix("Buffers:") {
                    mem_cache_kb += v.parse::<u64>().unwrap_or(0);
                }
            }
        } else if let Some(rest) = line.strip_prefix("NET:") {
            let p: Vec<u64> = rest.split_whitespace().filter_map(|s| s.parse().ok()).collect();
            if p.len() >= 2 {
                net_rx_bytes = p[0];
                net_tx_bytes = p[1];
            }
        } else if let Some(rest) = line.strip_prefix("DISK:") {
            let p: Vec<&str> = rest.split_whitespace().collect();
            if p.len() >= 4 {
                disk_dev = p[0].to_string();
                disk_used = p[1].to_string();
                disk_total = p[2].to_string();
                disk_pct = p[3].trim_end_matches('%').parse().unwrap_or(0);
            } else if let Some(first) = p.first() {
                disk_pct = first.trim_end_matches('%').parse().unwrap_or(0);
            }
        } else if let Some(rest) = line.strip_prefix("INODE:") {
            disk_inodes = rest.trim().to_string();
        } else if let Some(rest) = line.strip_prefix("COUNTS:") {
            let p: Vec<u32> = rest.split_whitespace().filter_map(|s| s.parse().ok()).collect();
            if p.len() >= 2 {
                proc_count = p[0];
                tcp_count = p[1];
            }
        } else if let Some(rest) = line.strip_prefix("TCP_COUNT:") {
            tcp_count = rest.trim().parse().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("UP:") {
            uptime = rest.trim().to_string();
        }
    }

    if let Some(cur) = raw2 {
        let mut guard = cpu_sample_cache().lock().unwrap();
        let baseline = guard.get(cache_key).copied().or(raw1);
        if let Some(prev) = baseline {
            let (b, u, s, w) = cur.delta_pcts(&prev);
            cpu_pct = b;
            cpu_usr = u;
            cpu_sys = s;
            cpu_iow = w;
        }
        guard.insert(cache_key.to_string(), cur);
    }

    let mem_total_mb = mem_total_kb / 1024;
    let mem_used_mb = mem_total_kb.saturating_sub(mem_avail_kb) / 1024;
    let mem_cache_mb = mem_cache_kb / 1024;

    NodeTelemetry {
        node_id: node_id.to_string(),
        live: true,
        os_pretty,
        cores,
        load_avg,
        cpu_pct,
        cpu_usr,
        cpu_sys,
        cpu_iow,
        mem_used_mb,
        mem_total_mb,
        mem_cache_mb,
        net_rx_bytes,
        net_tx_bytes,
        disk_pct,
        disk_dev,
        disk_used,
        disk_total,
        disk_inodes,
        proc_count,
        tcp_count,
        uptime,
        processes,
        ports,
        daemons,
        error: None,
    }
}

pub async fn container_action(node: &Node, runtime: &str, name: &str, action: &str) -> Result<SshExecResult> {
    let rt = validate_runtime(runtime)?;
    validate_identifier(name)?;
    let act = match action {
        a @ ("start" | "stop" | "restart" | "rm") => a,
        other => bail!("unsupported container action: {other}"),
    };
    let cmd = if act == "rm" {
        format!("{rt} rm -f {name}")
    } else {
        format!("{rt} {act} {name}")
    };
    exec(node, &cmd).await
}

pub async fn collect_auth_logs(node: &Node) -> Result<Vec<AuthLogRow>> {
    let cmd = "if command -v journalctl >/dev/null 2>&1; then journalctl -u ssh -u sshd -n 100 --no-pager 2>/dev/null; elif [ -r /var/log/auth.log ]; then tail -n 100 /var/log/auth.log; else echo 'ERR_NO_AUTH_LOG' >&2; exit 2; fi";
    let res = exec(node, cmd).await?;
    if res.exit_code != 0 && res.stdout.trim().is_empty() {
        bail!("failed to read SSH auth logs: {}", res.stderr.trim());
    }
    let mut rows = Vec::new();
    for line in res.stdout.lines().rev() {
        let is_fail = line.contains("Failed password") || line.contains("Invalid user");
        let is_ok = line.contains("Accepted publickey") || line.contains("Accepted password");
        if !is_fail && !is_ok {
            continue;
        }
        let tokens: Vec<&str> = line.split_whitespace().collect();
        let ip = tokens
            .iter()
            .position(|t| *t == "from")
            .and_then(|i| tokens.get(i + 1))
            .copied()
            .unwrap_or("—")
            .to_string();
        let user = tokens
            .iter()
            .position(|t| *t == "for")
            .and_then(|i| {
                if tokens.get(i + 1) == Some(&"invalid") {
                    tokens.get(i + 3)
                } else {
                    tokens.get(i + 1)
                }
            })
            .copied()
            .unwrap_or("unknown")
            .to_string();
        rows.push(AuthLogRow {
            ip,
            user,
            status: if is_fail { "FAILED".into() } else { "ACCEPTED".into() },
            raw: line.to_string(),
        });
        if rows.len() >= 50 {
            break;
        }
    }
    Ok(rows)
}

/// Counts failed SSH logins strictly within the last `window_secs` seconds (using `journalctl --since`
/// or returning raw tail lines for cursor-based new-event deduplication on non-systemd hosts) (`P2-03`).
pub async fn count_recent_failed_ssh_logins(
    node: &Node,
    window_secs: u64,
) -> Result<(usize, Option<String>)> {
    let cmd = format!(
        "if command -v journalctl >/dev/null 2>&1; then \
           echo 'MODE:JOURNAL'; journalctl -u ssh -u sshd --since '-{window_secs}s' --no-pager 2>/dev/null || true; \
         elif [ -r /var/log/auth.log ]; then \
           echo 'MODE:FILE'; tail -n 80 /var/log/auth.log; \
         fi"
    );
    let res = exec(node, &cmd).await?;
    let mut lines = res.stdout.lines();
    let mode = lines.next().unwrap_or("").trim();
    let fail_lines: Vec<&str> = lines
        .filter(|l| l.contains("Failed password") || l.contains("Invalid user"))
        .collect();
    if mode == "MODE:JOURNAL" {
        Ok((fail_lines.len(), fail_lines.last().map(|s| (*s).to_string())))
    } else {
        // Non-systemd fallback: encode lines joined by \n in cursor so monitor only counts newly arrived lines
        Ok((fail_lines.len(), Some(fail_lines.join("\n"))))
    }
}

pub async fn list_containers(node: &Node, runtime: &str) -> Result<Vec<ContainerInfo>> {
    let rt = validate_runtime(runtime)?;
    let cmd = format!("{rt} ps -a --format '{{{{.Names}}}}\t{{{{.Image}}}}\t{{{{.Status}}}}\t{{{{.Ports}}}}'");
    let res = exec(node, &cmd).await?;
    if res.exit_code != 0 {
        bail!("{} ps failed: {}", rt, res.stderr.trim());
    }
    let mut out = Vec::new();
    for line in res.stdout.lines() {
        let cols: Vec<&str> = line.split('\t').collect();
        if cols.len() >= 3 {
            let status = cols[2].trim().to_string();
            let status_lc = status.to_ascii_lowercase();
            let up = status_lc.starts_with("up");
            let health = if status_lc.contains("(unhealthy)") {
                "unhealthy"
            } else if status_lc.contains("(health: starting)") || status_lc.contains("(starting)") {
                "starting"
            } else if status_lc.contains("(healthy)") {
                "healthy"
            } else {
                "none"
            }
            .to_string();
            out.push(ContainerInfo {
                name: cols[0].trim().to_string(),
                image: cols[1].trim().to_string(),
                status,
                ports: cols.get(3).map(|s| s.trim()).unwrap_or("—").to_string(),
                up,
                health,
            });
        }
    }
    Ok(out)
}

pub async fn container_logs(node: &Node, runtime: &str, name: &str, tail: u32) -> Result<String> {
    let rt = validate_runtime(runtime)?;
    validate_identifier(name)?;
    let capped = tail.clamp(10, 1000);
    let cmd = format!("{rt} logs --tail {capped} {name}");
    let res = exec(node, &cmd).await?;
    if res.exit_code != 0 {
        bail!(
            "{} logs failed: {}",
            rt,
            if res.stderr.trim().is_empty() {
                res.stdout.trim()
            } else {
                res.stderr.trim()
            }
        );
    }
    let merged = if res.stderr.is_empty() {
        res.stdout
    } else if res.stdout.is_empty() {
        res.stderr
    } else {
        format!("{}\n{}", res.stdout.trim_end(), res.stderr.trim_end())
    };
    Ok(merged)
}

fn is_git_forge_entry(h: &SshConfigHost) -> bool {
    if h.user.eq_ignore_ascii_case("git") {
        return true;
    }
    let host = h.host.to_ascii_lowercase();
    matches!(
        host.as_str(),
        "github.com"
            | "ssh.github.com"
            | "gitlab.com"
            | "gitee.com"
            | "bitbucket.org"
            | "codeberg.org"
    )
}

pub fn parse_ssh_config_str(content: &str) -> Vec<SshConfigHost> {
    let default_user = std::env::var("USER").unwrap_or_else(|_| "root".to_string());
    let mut hosts: Vec<SshConfigHost> = Vec::new();
    let mut current_indices: Vec<usize> = Vec::new();
    let mut in_wildcard = false;
    let mut wildcard_user: Option<String> = None;
    let mut wildcard_key: Option<String> = None;

    for raw_line in content.lines() {
        let line = raw_line.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let mut parts = line.split_whitespace();
        let Some(key) = parts.next() else { continue };
        let val = parts.collect::<Vec<_>>().join(" ");
        if val.is_empty() {
            continue;
        }

        match key.to_ascii_lowercase().as_str() {
            "host" => {
                current_indices.clear();
                in_wildcard = false;
                for alias in val.split_whitespace() {
                    if alias == "*" {
                        in_wildcard = true;
                        continue;
                    }
                    if alias.contains('*') || alias.contains('?') || alias.starts_with('!') || alias.is_empty() {
                        continue;
                    }
                    let idx = hosts.len();
                    hosts.push(SshConfigHost {
                        alias: alias.to_string(),
                        host: alias.to_string(),
                        port: 22,
                        user: wildcard_user.clone().unwrap_or_else(|| default_user.clone()),
                        identity_file: wildcard_key
                            .clone()
                            .unwrap_or_else(|| "~/.ssh/id_ed25519".to_string()),
                    });
                    current_indices.push(idx);
                }
            }
            "hostname" => {
                for &i in &current_indices {
                    hosts[i].host = val.clone();
                }
            }
            "port" => {
                if let Ok(p) = val.parse::<u16>() {
                    for &i in &current_indices {
                        hosts[i].port = p;
                    }
                }
            }
            "user" => {
                if in_wildcard && current_indices.is_empty() {
                    wildcard_user = Some(val.clone());
                }
                for &i in &current_indices {
                    hosts[i].user = val.clone();
                }
            }
            "identityfile" => {
                if in_wildcard && current_indices.is_empty() {
                    wildcard_key = Some(val.clone());
                }
                for &i in &current_indices {
                    hosts[i].identity_file = val.clone();
                }
            }
            _ => {}
        }
    }

    hosts
        .into_iter()
        .filter(|h| !h.host.is_empty() && !is_git_forge_entry(h))
        .collect()
}

fn read_ssh_config_with_includes(path: &std::path::Path, depth: usize) -> String {
    if depth > 4 {
        return String::new();
    }
    let Ok(raw) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let base_dir = path.parent().unwrap_or_else(|| std::path::Path::new("."));
    let mut combined = String::new();
    for line in raw.lines() {
        let clean = line.split('#').next().unwrap_or("").trim();
        let mut parts = clean.split_whitespace();
        if let Some(k) = parts.next() {
            if k.eq_ignore_ascii_case("include") {
                for pat in parts {
                    let expanded = expand_tilde(pat);
                    let inc_path = if std::path::Path::new(&expanded).is_absolute() {
                        PathBuf::from(expanded)
                    } else {
                        base_dir.join(expanded)
                    };
                    if inc_path.is_file() {
                        combined.push_str(&read_ssh_config_with_includes(&inc_path, depth + 1));
                        combined.push('\n');
                    } else if let Some(parent) = inc_path.parent() {
                        if let Ok(rd) = std::fs::read_dir(parent) {
                            let mut files: Vec<PathBuf> = rd.filter_map(|e| e.ok().map(|x| x.path())).collect();
                            files.sort();
                            for f in files {
                                if f.is_file() {
                                    combined.push_str(&read_ssh_config_with_includes(&f, depth + 1));
                                    combined.push('\n');
                                }
                            }
                        }
                    }
                }
                continue;
            }
        }
        combined.push_str(line);
        combined.push('\n');
    }
    combined
}

pub fn discover_ssh_config() -> Vec<SshConfigHost> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let path = home.join(".ssh").join("config");
    let content = read_ssh_config_with_includes(&path, 0);
    if content.is_empty() {
        return Vec::new();
    }
    let mut list = parse_ssh_config_str(&content);

    // Enrich via `ssh -G <alias>` so OpenSSH's own canonical config evaluation applies
    for entry in &mut list {
        if let Ok(out) = std::process::Command::new("ssh").arg("-G").arg(&entry.alias).output() {
            if out.status.success() {
                let txt = String::from_utf8_lossy(&out.stdout);
                let mut first_ident: Option<String> = None;
                for l in txt.lines() {
                    let mut p = l.split_whitespace();
                    let Some(k) = p.next() else { continue };
                    let Some(v) = p.next() else { continue };
                    match k {
                        "hostname" => entry.host = v.to_string(),
                        "user" => entry.user = v.to_string(),
                        "port" => {
                            if let Ok(port) = v.parse::<u16>() {
                                entry.port = port;
                            }
                        }
                        "identityfile" if first_ident.is_none() => {
                            let exp = expand_tilde(v);
                            if std::path::Path::new(&exp).exists() {
                                first_ident = Some(v.to_string());
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(id_file) = first_ident {
                    entry.identity_file = id_file;
                }
            }
        }
    }
    list.retain(|h| !is_git_forge_entry(h));
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ssh_config_entries_and_skips_wildcards() {
        let sample = r#"
# Comment
Host *
    ServerAliveInterval 60
    User ops

Host hk-01 hk-01-alt
    HostName 47.92.118.42
    User rootless
    Port 2222
    IdentityFile ~/.ssh/id_ed25519

Host sh-02
    HostName 101.132.44.19

Host github.com
    HostName github.com
    User git
"#;
        let parsed = parse_ssh_config_str(sample);
        assert_eq!(parsed.len(), 3);
        assert_eq!(parsed[0].alias, "hk-01");
        assert_eq!(parsed[0].host, "47.92.118.42");
        assert_eq!(parsed[0].user, "rootless");
        assert_eq!(parsed[0].port, 2222);
        assert_eq!(parsed[1].alias, "hk-01-alt");
        assert_eq!(parsed[2].alias, "sh-02");
        assert_eq!(parsed[2].user, "ops");
        assert_eq!(parsed[2].port, 22);
    }

    #[test]
    fn parses_linux_telemetry_output_and_cpu_delta() {
        let raw1 = "CPU_RAW1:100 0 50 850 0 0 0 0\nCPU_RAW:130 0 70 900 0 0 0 0\nLOAD:0.42 0.31 0.25\nMEM:MemTotal:4096000 MemAvailable:2048000 \nDISK:34%\nUP:up 12 days\n";
        let t = parse_telemetry_with_cache("hk-01", "hk-01-test", raw1);
        assert!(t.live);
        assert_eq!(t.load_avg, "0.42 / 0.31 / 0.25");
        assert_eq!(t.mem_total_mb, 4000);
        assert_eq!(t.mem_used_mb, 2000);
        assert_eq!(t.disk_pct, 34);
        // Delta: du=30, ds=20, di=50, total=100 -> 50.0% busy
        assert!((t.cpu_pct - 50.0).abs() < 0.1);
    }

    #[test]
    fn parses_nul_sftp_records_with_double_spaces_and_symlinks() {
        let out = "CWD:/srv\tTRUNC:0\nreport  final.txt\x1f0\x1f0\x1f\x1f-rw-r--r--\x1f2048\x1f2026-12-26 18:00\x00current\x1f1\x1f1\x1f/srv/releases/v2\x1flrwxrwxrwx\x1f16\x1f2026-12-26 18:01\x00";
        let parsed = parse_nul_dir_output("/srv", out).unwrap();
        assert_eq!(parsed.entries.len(), 2);
        assert_eq!(parsed.entries[0].name, "current");
        assert!(parsed.entries[0].is_symlink);
        assert_eq!(parsed.entries[0].link_target, "/srv/releases/v2");
        assert_eq!(parsed.entries[1].name, "report  final.txt");
    }

    #[test]
    fn rejects_shell_injection_in_identifiers() {
        assert!(validate_identifier("taoxuan-api_1.0").is_ok());
        assert!(validate_identifier("foo; rm -rf /").is_err());
        assert!(validate_ip("209.141.58.12").is_ok());
        assert!(validate_ip("1.2.3.4 && whoami").is_err());
    }

    #[test]
    fn ssh_config_alias_verification_rejects_drifted_or_vanished_alias() {
        // P1-19 verification
        let node = Node {
            id: "hk-01".into(),
            host: "198.51.100.10".into(),
            port: 22,
            user: "root".into(),
            key_path: "~/.ssh/id_ed25519".into(),
            spec: "ssh-config:hk-01".into(),
            created_at: "2026-12-27".into(),
        };
        let matching = vec![SshConfigHost {
            alias: "hk-01".into(),
            host: "198.51.100.10".into(),
            port: 22,
            user: "root".into(),
            identity_file: "~/.ssh/id_ed25519".into(),
        }];
        assert!(verify_alias_against_discovered(&node, &matching).is_ok());

        // Vanished alias must be rejected instead of falling through to wildcard/DNS
        assert!(verify_alias_against_discovered(&node, &[]).is_err());

        // Drifted IP must be rejected
        let drifted = vec![SshConfigHost {
            alias: "hk-01".into(),
            host: "203.0.113.55".into(),
            port: 22,
            user: "root".into(),
            identity_file: "~/.ssh/id_ed25519".into(),
        }];
        assert!(verify_alias_against_discovered(&node, &drifted).is_err());
    }
}
