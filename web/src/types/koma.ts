export type TabId =
  | 'node'
  | 'services'
  | 'podman'
  | 'docker'
  | 'release'
  | 'deploy'
  | 'sftp'
  | 'proxy'
  | 'store'
  | 'shell';

export interface NodeItem {
  id: string;
  host: string;
  port: number;
  user: string;
  key_path: string;
  spec: string;
  created_at: string;
}

export type NodeReachability = 'healthy' | 'offline' | 'unknown';

export function nodeSignature(n: NodeItem | null | undefined): string {
  if (!n) return '';
  return `${n.id}|${n.user}@${n.host}:${n.port}|${n.key_path}|${n.spec}`;
}

export function nodeTargetFingerprint(n: NodeItem | null | undefined): string {
  if (!n) return '';
  return `${n.user}@${n.host}:${n.port}`;
}

export function nodeHealthKey(n: NodeItem | null | undefined): string {
  if (!n) return '';
  return `${n.id}|${n.user}@${n.host}:${n.port}`;
}

export interface SshConfigHost {
  alias: string;
  host: string;
  port: number;
  user: string;
  identity_file: string;
}

export interface HealthResp {
  ok: boolean;
  service: string;
  version: string;
  nodes_count: number;
  pending_approvals: number;
  policy: string;
}

export interface ProcRow {
  pid: string;
  cmd: string;
  cpu: string;
  rss_mb: string;
}

export interface DaemonRow {
  name: string;
  status: string;
}

export interface NodeTelemetry {
  node_id: string;
  live: boolean;
  os_pretty: string;
  cores: number;
  load_avg: string;
  cpu_pct: number;
  cpu_usr: number;
  cpu_sys: number;
  cpu_iow: number;
  mem_used_mb: number;
  mem_total_mb: number;
  mem_cache_mb: number;
  net_rx_bytes: number;
  net_tx_bytes: number;
  disk_pct: number;
  disk_dev: string;
  disk_used: string;
  disk_total: string;
  disk_inodes: string;
  proc_count: number;
  tcp_count: number;
  uptime: string;
  processes: ProcRow[];
  ports: string[];
  daemons: DaemonRow[];
  error?: string | null;
}

export interface ContainerInfo {
  name: string;
  image: string;
  status: string;
  ports: string;
  up: boolean;
  health?: 'healthy' | 'unhealthy' | 'starting' | 'none' | string;
}

export interface SftpEntry {
  name: string;
  is_dir: boolean;
  is_symlink: boolean;
  link_target: string;
  perm: string;
  size_bytes: number;
  size_human: string;
  modified: string;
}

export interface SftpListResp {
  cwd: string;
  entries: SftpEntry[];
  truncated: boolean;
}

export interface SftpReadResp {
  path: string;
  resolved_path?: string;
  content: string;
  size_bytes: number;
}

export interface AuthLogRow {
  ip: string;
  user: string;
  status: 'FAILED' | 'ACCEPTED' | string;
  raw: string;
}

export interface ExecResp {
  exit_code: number;
  stdout: string;
  stderr: string;
  duration_ms: number;
}

export interface AiConfigPublic {
  policy: 'read_only' | 'approve_writes' | 'disabled' | string;
  token_masked: string;
}

export interface AiApproval {
  id: string;
  agent: string;
  node: string;
  node_target: string;
  tool: string;
  tier: string;
  cmd: string;
  reason: string;
  snap: string;
  status: string;
  time: string;
}

export interface AiAuditEntry {
  id: string;
  time: string;
  agent: string;
  node: string;
  tool: string;
  tier: string;
  status: string;
  ms: number;
  cmd: string;
  snap: string;
  output: string;
}
