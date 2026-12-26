use crate::models::{AuthLogRow, ContainerInfo, Node, NodeTelemetry, NodeTestResult, ProcRow, SshConfigHost};
use anyhow::{Context, Result, bail};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Instant;
use tokio::process::{Child, Command};

#[derive(Debug, Clone)]
pub struct SshExecResult {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
    pub duration_ms: u64,
}

pub struct TunnelManager {
    active: Mutex<HashMap<String, Child>>,
}

impl TunnelManager {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(HashMap::new()),
        }
    }

    pub fn open_tunnel(&self, node: &Node, local_port: u16, remote_port: u16) -> Result<String> {
        let key = format!("{}:{}:{}", node.id, local_port, remote_port);
        let mut map = self.active.lock().unwrap();
        if let Some(child) = map.get_mut(&key) {
            if child.try_wait()?.is_none() {
                return Ok(format!("http://127.0.0.1:{local_port}"));
            }
        }

        let mut cmd = base_ssh_command(node);
        cmd.arg("-N")
            .arg("-o")
            .arg("ExitOnForwardFailure=yes")
            .arg("-L")
            .arg(format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}"))
            .arg(format!("{}@{}", node.user, node.host));
        let child = cmd.spawn().context("failed to spawn ssh tunnel")?;
        map.insert(key, child);
        Ok(format!("http://127.0.0.1:{local_port}"))
    }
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
    dir
}

fn expand_tilde(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest).to_string_lossy().to_string();
        }
    }
    path.to_string()
}

fn base_ssh_command(node: &Node) -> Command {
    let ctl = control_dir().join("%C");
    let mut cmd = Command::new("ssh");
    cmd.arg("-o")
        .arg("BatchMode=yes")
        .arg("-o")
        .arg("ConnectTimeout=5")
        .arg("-o")
        .arg("StrictHostKeyChecking=accept-new")
        .arg("-o")
        .arg("ControlMaster=auto")
        .arg("-o")
        .arg("ControlPersist=120s")
        .arg("-o")
        .arg(format!("ControlPath={}", ctl.display()))
        .arg("-p")
        .arg(node.port.to_string());

    let key = expand_tilde(node.key_path.trim());
    if !key.is_empty() && std::path::Path::new(&key).exists() {
        cmd.arg("-i").arg(key);
    }
    cmd
}

pub async fn exec(node: &Node, remote_cmd: &str) -> Result<SshExecResult> {
    let start = Instant::now();
    let mut cmd = base_ssh_command(node);
    cmd.arg(format!("{}@{}", node.user, node.host))
        .arg(remote_cmd);

    let output = cmd.output().await.context("failed to invoke ssh binary")?;
    let duration_ms = start.elapsed().as_millis() as u64;
    Ok(SshExecResult {
        stdout: String::from_utf8_lossy(&output.stdout).to_string(),
        stderr: String::from_utf8_lossy(&output.stderr).to_string(),
        exit_code: output.status.code().unwrap_or(-1),
        duration_ms,
    })
}

pub async fn test_connection(node: &Node) -> NodeTestResult {
    match exec(node, "hostname && uname -r").await {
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

pub async fn collect_telemetry(node: &Node) -> NodeTelemetry {
    let script = r#"echo "LOAD:$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null || echo '0 0 0')"
echo "MEM:$(awk '/MemTotal|MemAvailable/{print $1 $2}' /proc/meminfo 2>/dev/null | tr '\n' ' ')"
echo "DISK:$(df -P / 2>/dev/null | awk 'NR==2{print $5}')"
echo "UP:$(uptime -p 2>/dev/null || echo 'up')"
echo "---PROCS---"
ps -eo pid,comm,pcpu,rss --sort=-%cpu 2>/dev/null | head -n 9 | tail -n +2
echo "---PORTS---"
ss -tulnH 2>/dev/null | awk '{print $5}' | head -n 12"#;

    match exec(node, script).await {
        Ok(res) if res.exit_code == 0 => parse_telemetry(&node.id, &res.stdout),
        Ok(res) => NodeTelemetry {
            node_id: node.id.clone(),
            live: false,
            load_avg: "—".into(),
            cpu_pct: 0.0,
            mem_used_mb: 0,
            mem_total_mb: 0,
            disk_pct: 0,
            uptime: "OFFLINE".into(),
            processes: Vec::new(),
            ports: Vec::new(),
            error: Some(res.stderr.trim().to_string()),
        },
        Err(e) => NodeTelemetry {
            node_id: node.id.clone(),
            live: false,
            load_avg: "—".into(),
            cpu_pct: 0.0,
            mem_used_mb: 0,
            mem_total_mb: 0,
            disk_pct: 0,
            uptime: "OFFLINE".into(),
            processes: Vec::new(),
            ports: Vec::new(),
            error: Some(e.to_string()),
        },
    }
}

pub fn parse_telemetry(node_id: &str, raw: &str) -> NodeTelemetry {
    let mut load_avg = "0.00 / 0.00 / 0.00".to_string();
    let mut mem_total_kb: u64 = 0;
    let mut mem_avail_kb: u64 = 0;
    let mut disk_pct: u64 = 0;
    let mut uptime = "—".to_string();
    let mut processes = Vec::new();
    let mut ports = Vec::new();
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
        if section == "procs" {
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
        if let Some(rest) = line.strip_prefix("LOAD:") {
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.len() >= 3 {
                load_avg = format!("{} / {} / {}", parts[0], parts[1], parts[2]);
            }
        } else if let Some(rest) = line.strip_prefix("MEM:") {
            for tok in rest.split_whitespace() {
                if let Some(v) = tok.strip_prefix("MemTotal:") {
                    mem_total_kb = v.parse().unwrap_or(0);
                } else if let Some(v) = tok.strip_prefix("MemAvailable:") {
                    mem_avail_kb = v.parse().unwrap_or(0);
                }
            }
        } else if let Some(rest) = line.strip_prefix("DISK:") {
            disk_pct = rest.trim().trim_end_matches('%').parse().unwrap_or(0);
        } else if let Some(rest) = line.strip_prefix("UP:") {
            uptime = rest.trim().to_string();
        }
    }

    let mem_total_mb = mem_total_kb / 1024;
    let mem_used_mb = mem_total_kb.saturating_sub(mem_avail_kb) / 1024;
    let first_load: f64 = load_avg
        .split('/')
        .next()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(0.0);

    NodeTelemetry {
        node_id: node_id.to_string(),
        live: true,
        load_avg,
        cpu_pct: (first_load * 25.0).min(100.0),
        mem_used_mb,
        mem_total_mb,
        disk_pct,
        uptime,
        processes,
        ports,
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
    let cmd = "journalctl -u ssh -u sshd -n 100 --no-pager 2>/dev/null || tail -n 100 /var/log/auth.log 2>/dev/null";
    let res = exec(node, cmd).await?;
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
        if rows.len() >= 40 {
            break;
        }
    }
    Ok(rows)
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
            let up = status.to_ascii_lowercase().starts_with("up");
            out.push(ContainerInfo {
                name: cols[0].trim().to_string(),
                image: cols[1].trim().to_string(),
                status,
                ports: cols.get(3).map(|s| s.trim()).unwrap_or("—").to_string(),
                up,
            });
        }
    }
    Ok(out)
}

pub async fn container_logs(node: &Node, runtime: &str, name: &str, tail: u32) -> Result<String> {
    let rt = validate_runtime(runtime)?;
    validate_identifier(name)?;
    let capped = tail.clamp(10, 1000);
    let cmd = format!("{rt} logs --tail {capped} {name} 2>&1");
    let res = exec(node, &cmd).await?;
    Ok(res.stdout)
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
    let mut hosts = Vec::new();
    let mut cur: Option<SshConfigHost> = None;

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
                if let Some(prev) = cur.take() {
                    if !prev.host.is_empty() && !is_git_forge_entry(&prev) {
                        hosts.push(prev);
                    }
                }
                let alias = val.split_whitespace().next().unwrap_or("").to_string();
                if !alias.contains('*') && !alias.contains('?') && !alias.is_empty() {
                    cur = Some(SshConfigHost {
                        alias: alias.clone(),
                        host: alias,
                        port: 22,
                        user: "root".to_string(),
                        identity_file: "~/.ssh/id_ed25519".to_string(),
                    });
                }
            }
            "hostname" => {
                if let Some(c) = cur.as_mut() {
                    c.host = val;
                }
            }
            "port" => {
                if let Some(c) = cur.as_mut() {
                    if let Ok(p) = val.parse::<u16>() {
                        c.port = p;
                    }
                }
            }
            "user" => {
                if let Some(c) = cur.as_mut() {
                    c.user = val;
                }
            }
            "identityfile" => {
                if let Some(c) = cur.as_mut() {
                    c.identity_file = val;
                }
            }
            _ => {}
        }
    }

    if let Some(last) = cur {
        if !last.host.is_empty() && !is_git_forge_entry(&last) {
            hosts.push(last);
        }
    }
    hosts
}

pub fn discover_ssh_config() -> Vec<SshConfigHost> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let path = home.join(".ssh").join("config");
    match std::fs::read_to_string(path) {
        Ok(content) => parse_ssh_config_str(&content),
        Err(_) => Vec::new(),
    }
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

Host hk-01
    HostName 47.92.118.42
    User rootless
    Port 2222
    IdentityFile ~/.ssh/id_ed25519

Host sh-02
    HostName 101.132.44.19
    User ops

Host github.com
    HostName github.com
    User git
"#;
        let parsed = parse_ssh_config_str(sample);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].alias, "hk-01");
        assert_eq!(parsed[0].host, "47.92.118.42");
        assert_eq!(parsed[0].user, "rootless");
        assert_eq!(parsed[0].port, 2222);
        assert_eq!(parsed[1].alias, "sh-02");
        assert_eq!(parsed[1].port, 22);
    }

    #[test]
    fn parses_linux_telemetry_output() {
        let raw = "LOAD:0.42 0.31 0.25\nMEM:MemTotal:4096000 MemAvailable:2048000 \nDISK:34%\nUP:up 12 days\n";
        let t = parse_telemetry("hk-01", raw);
        assert!(t.live);
        assert_eq!(t.load_avg, "0.42 / 0.31 / 0.25");
        assert_eq!(t.mem_total_mb, 4000);
        assert_eq!(t.mem_used_mb, 2000);
        assert_eq!(t.disk_pct, 34);
    }

    #[test]
    fn rejects_shell_injection_in_identifiers() {
        assert!(validate_identifier("taoxuan-api_1.0").is_ok());
        assert!(validate_identifier("foo; rm -rf /").is_err());
        assert!(validate_ip("209.141.58.12").is_ok());
        assert!(validate_ip("1.2.3.4 && whoami").is_err());
    }
}
