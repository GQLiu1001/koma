use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Node {
    pub id: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub key_path: String,
    pub spec: String,
    pub created_at: String,
}

impl Node {
    pub fn target_fingerprint(&self) -> String {
        format!("{}@{}:{}", self.user, self.host, self.port)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateNodeReq {
    pub id: String,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default = "default_ssh_user")]
    pub user: String,
    #[serde(default = "default_key_path")]
    pub key_path: String,
    #[serde(default)]
    pub spec: String,
    #[serde(default)]
    pub overwrite: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TestRawNodeReq {
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default = "default_ssh_user")]
    pub user: String,
    #[serde(default = "default_key_path")]
    pub key_path: String,
    #[serde(default)]
    pub spec: String,
}

fn default_ssh_port() -> u16 {
    22
}
fn default_ssh_user() -> String {
    "root".to_string()
}
fn default_key_path() -> String {
    "~/.ssh/id_ed25519".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SshConfigHost {
    pub alias: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub identity_file: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub hostname: String,
    pub kernel: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeTelemetry {
    pub node_id: String,
    pub live: bool,
    pub os_pretty: String,
    pub cores: u32,
    pub load_avg: String,
    pub cpu_pct: f64,
    pub cpu_usr: f64,
    pub cpu_sys: f64,
    pub cpu_iow: f64,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub mem_cache_mb: u64,
    pub net_rx_bytes: u64,
    pub net_tx_bytes: u64,
    pub disk_pct: u64,
    pub disk_dev: String,
    pub disk_used: String,
    pub disk_total: String,
    pub disk_inodes: String,
    pub proc_count: u32,
    pub tcp_count: u32,
    pub uptime: String,
    #[serde(default)]
    pub processes: Vec<ProcRow>,
    #[serde(default)]
    pub ports: Vec<String>,
    #[serde(default)]
    pub daemons: Vec<DaemonRow>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonRow {
    pub name: String,
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProcRow {
    pub pid: String,
    pub cmd: String,
    pub cpu: String,
    pub rss_mb: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthLogRow {
    pub ip: String,
    pub user: String,
    pub status: String,
    pub raw: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecResp {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerInfo {
    pub name: String,
    pub image: String,
    pub status: String,
    pub ports: String,
    pub up: bool,
    #[serde(default = "default_container_health")]
    pub health: String,
}

fn default_container_health() -> String {
    "none".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpEntry {
    pub name: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub link_target: String,
    pub perm: String,
    pub size_bytes: u64,
    pub size_human: String,
    pub modified: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpListResp {
    pub cwd: String,
    pub entries: Vec<SftpEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SftpReadResp {
    pub path: String,
    #[serde(default)]
    pub resolved_path: String,
    pub content: String,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConfig {
    pub policy: String, // "read_only" | "approve_writes" | "disabled"
    pub token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConfigPublic {
    pub policy: String,
    pub token_masked: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateAiConfigReq {
    pub policy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiApproval {
    pub id: String,
    pub agent: String,
    pub node: String,
    pub node_target: String,
    pub tool: String,
    pub tier: String,
    pub cmd: String,
    pub reason: String,
    pub snap: String,
    pub status: String,
    pub time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiAuditEntry {
    pub id: String,
    pub time: String,
    pub agent: String,
    pub node: String,
    pub tool: String,
    pub tier: String,
    pub status: String,
    pub ms: u64,
    pub cmd: String,
    pub snap: String,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HealthResp {
    pub ok: bool,
    pub service: String,
    pub version: String,
    pub build_id: String,
    pub nodes_count: usize,
    pub pending_approvals: usize,
    pub policy: String,
}
