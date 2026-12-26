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
    pub load_avg: String,
    pub cpu_pct: f64,
    pub mem_used_mb: u64,
    pub mem_total_mb: u64,
    pub disk_pct: u64,
    pub uptime: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContainerInfo {
    pub name: String,
    pub image: String,
    pub status: String,
    pub ports: String,
    pub up: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiConfig {
    pub policy: String, // "read_only" | "approve_writes" | "disabled"
    pub token: String,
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
    pub version: String,
    pub nodes_count: usize,
    pub pending_approvals: usize,
    pub policy: String,
}
