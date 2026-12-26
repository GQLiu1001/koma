import type {
  AiApproval,
  AiAuditEntry,
  AiConfig,
  AuthLogRow,
  ContainerInfo,
  ExecResp,
  HealthResp,
  NodeItem,
  NodeTelemetry,
  SshConfigHost,
} from '../types/koma';

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
  }
  return data as T;
}

export const api = {
  health: () => jsonFetch<HealthResp>('/api/health'),
  listNodes: () => jsonFetch<NodeItem[]>('/api/nodes'),
  discoverSshConfig: () => jsonFetch<SshConfigHost[]>('/api/nodes/ssh-config'),
  upsertNode: (body: { id: string; host: string; port: number; user: string; key_path: string; spec?: string }) =>
    jsonFetch<NodeItem>('/api/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  deleteNode: (id: string) =>
    jsonFetch<{ removed: boolean }>(`/api/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testNode: (id: string) =>
    jsonFetch<{ ok: boolean; latency_ms: number; hostname: string; kernel: string; error?: string }>(
      `/api/nodes/${encodeURIComponent(id)}/test`,
      { method: 'POST' },
    ),
  telemetry: (id: string) => jsonFetch<NodeTelemetry>(`/api/nodes/${encodeURIComponent(id)}/telemetry`),
  listContainers: (id: string, rt: 'podman' | 'docker') =>
    jsonFetch<ContainerInfo[]>(`/api/nodes/${encodeURIComponent(id)}/containers/${rt}`),
  containerAction: (id: string, rt: 'podman' | 'docker', name: string, action: 'start' | 'stop' | 'restart' | 'rm') =>
    jsonFetch<ExecResp>(
      `/api/nodes/${encodeURIComponent(id)}/containers/${rt}/${encodeURIComponent(name)}/${action}`,
      { method: 'POST' },
    ),
  containerLogs: (id: string, rt: 'podman' | 'docker', name: string, tail = 200) =>
    jsonFetch<{ logs: string }>(
      `/api/nodes/${encodeURIComponent(id)}/containers/${rt}/${encodeURIComponent(name)}/logs?tail=${tail}`,
    ),
  authLogs: (id: string) => jsonFetch<AuthLogRow[]>(`/api/nodes/${encodeURIComponent(id)}/auth-logs`),
  exec: (id: string, command: string) =>
    jsonFetch<ExecResp>(`/api/nodes/${encodeURIComponent(id)}/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command }),
    }),
  openTunnel: (id: string, local_port: number, remote_port: number) =>
    jsonFetch<{ url: string }>(`/api/nodes/${encodeURIComponent(id)}/tunnel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ local_port, remote_port }),
    }),
  uploadFile: async (id: string, remotePath: string, file: File) => {
    const res = await fetch(
      `/api/nodes/${encodeURIComponent(id)}/sftp/upload?path=${encodeURIComponent(remotePath)}`,
      { method: 'POST', body: file },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    return data as { ok: boolean; bytes: number };
  },
  downloadUrl: (id: string, remotePath: string) =>
    `/api/nodes/${encodeURIComponent(id)}/sftp/download?path=${encodeURIComponent(remotePath)}`,
  getState: <T>(key: string) => jsonFetch<{ exists: boolean; value: T | null }>(`/api/state/${encodeURIComponent(key)}`),
  setState: <T>(key: string, value: T) =>
    jsonFetch<{ ok: boolean }>(`/api/state/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    }),
  getAiConfig: () => jsonFetch<AiConfig>('/api/ai/config'),
  setAiPolicy: (policy: string) =>
    jsonFetch<AiConfig>('/api/ai/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy }),
    }),
  rotateAiToken: () => jsonFetch<AiConfig>('/api/ai/token/rotate', { method: 'POST' }),
  listApprovals: () => jsonFetch<AiApproval[]>('/api/ai/approvals'),
  resolveApproval: (id: string, approve: boolean) =>
    jsonFetch<AiAuditEntry>(`/api/ai/approvals/${encodeURIComponent(id)}/${approve ? 'approve' : 'reject'}`, {
      method: 'POST',
    }),
  listAudit: (limit = 50) => jsonFetch<AiAuditEntry[]>(`/api/ai/audit?limit=${limit}`),
};
