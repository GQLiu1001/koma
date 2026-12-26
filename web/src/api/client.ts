import type {
  AiApproval,
  AiAuditEntry,
  AiConfigPublic,
  AuthLogRow,
  ContainerInfo,
  ExecResp,
  HealthResp,
  NodeItem,
  NodeTelemetry,
  SftpListResp,
  SftpReadResp,
  SshConfigHost,
} from '../types/koma';

let cachedCsrf: string | null = null;
let bootstrapPromise: Promise<string> | null = null;

function readMetaCsrf(): string | null {
  const el = document.querySelector<HTMLMetaElement>('meta[name="koma-csrf"]');
  return el?.content || null;
}

export async function ensureCsrfToken(): Promise<string> {
  if (cachedCsrf) return cachedCsrf;
  const fromMeta = readMetaCsrf();
  if (fromMeta) {
    cachedCsrf = fromMeta;
    return fromMeta;
  }
  if (!bootstrapPromise) {
    bootstrapPromise = fetch('/api/auth/bootstrap', { credentials: 'same-origin' })
      .then((r) => r.json())
      .then((d: { csrf?: string }) => {
        cachedCsrf = d.csrf || '';
        return cachedCsrf;
      })
      .finally(() => {
        bootstrapPromise = null;
      });
  }
  return bootstrapPromise;
}

export function getSyncCsrfToken(): string {
  return cachedCsrf || readMetaCsrf() || '';
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const csrf = url === '/api/health' ? '' : await ensureCsrfToken();
  const headers = new Headers(init?.headers || {});
  if (csrf) headers.set('X-Koma-Csrf', csrf);

  let res = await fetch(url, { ...init, headers, credentials: 'same-origin' });
  if (res.status === 401 && url !== '/api/health') {
    cachedCsrf = null;
    const fresh = await ensureCsrfToken();
    if (fresh) {
      headers.set('X-Koma-Csrf', fresh);
      res = await fetch(url, { ...init, headers, credentials: 'same-origin' });
    }
  }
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
  upsertNode: (body: {
    id: string;
    host: string;
    port: number;
    user: string;
    key_path: string;
    spec?: string;
    overwrite?: boolean;
  }) =>
    jsonFetch<NodeItem>('/api/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  testRawNode: (body: { host: string; port: number; user: string; key_path: string; spec?: string }) =>
    jsonFetch<{ ok: boolean; latency_ms: number; hostname: string; kernel: string; error?: string }>(
      '/api/nodes/test-raw',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    ),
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
  execStream: async (
    id: string,
    command: string,
    onChunk: (text: string) => void,
  ): Promise<{ exit_code: number; output: string }> => {
    const csrf = await ensureCsrfToken();
    const res = await fetch(`/api/nodes/${encodeURIComponent(id)}/exec-stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(csrf ? { 'X-Koma-Csrf': csrf } : {}),
      },
      credentials: 'same-origin',
      body: JSON.stringify({ command }),
    });
    if (!res.ok || !res.body) {
      const errData = await res.json().catch(() => ({}));
      throw new Error((errData as { error?: string }).error || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let full = '';
    let exitCode = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = decoder.decode(value, { stream: true });
      full += chunk;
      const markerIdx = full.lastIndexOf('\n__KOMA_EXIT__:');
      if (markerIdx >= 0) {
        const tail = full.slice(markerIdx);
        const m = tail.match(/\n__KOMA_EXIT__:(-?\d+)\n?/);
        if (m) {
          exitCode = parseInt(m[1], 10);
          const clean = full.slice(0, markerIdx);
          onChunk(clean);
          full = clean;
          continue;
        }
      }
      onChunk(full);
    }
    return { exit_code: exitCode, output: full };
  },
  openTunnel: (id: string, local_port: number, remote_port: number) =>
    jsonFetch<{ url: string }>(`/api/nodes/${encodeURIComponent(id)}/tunnel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ local_port, remote_port }),
    }),
  sftpList: (id: string, remotePath: string) =>
    jsonFetch<SftpListResp>(
      `/api/nodes/${encodeURIComponent(id)}/sftp/list?path=${encodeURIComponent(remotePath)}`,
    ),
  sftpRead: (id: string, remotePath: string) =>
    jsonFetch<SftpReadResp>(
      `/api/nodes/${encodeURIComponent(id)}/sftp/read?path=${encodeURIComponent(remotePath)}`,
    ),
  uploadFile: async (id: string, remotePath: string, file: File) => {
    const csrf = await ensureCsrfToken();
    const res = await fetch(
      `/api/nodes/${encodeURIComponent(id)}/sftp/upload?path=${encodeURIComponent(remotePath)}`,
      {
        method: 'POST',
        headers: csrf ? { 'X-Koma-Csrf': csrf } : undefined,
        credentials: 'same-origin',
        body: file,
      },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    return data as { ok: boolean; bytes: number };
  },
  downloadUrl: (id: string, remotePath: string) => {
    const csrf = getSyncCsrfToken();
    return `/api/nodes/${encodeURIComponent(id)}/sftp/download?path=${encodeURIComponent(remotePath)}&csrf=${encodeURIComponent(csrf)}`;
  },
  ptyWsUrl: async (id: string, cols: number, rows: number) => {
    const csrf = await ensureCsrfToken();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}/api/nodes/${encodeURIComponent(id)}/pty?cols=${cols}&rows=${rows}&csrf=${encodeURIComponent(csrf)}`;
  },
  getState: <T>(key: string) => jsonFetch<{ exists: boolean; value: T | null }>(`/api/state/${encodeURIComponent(key)}`),
  setState: <T>(key: string, value: T) =>
    jsonFetch<{ ok: boolean }>(`/api/state/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    }),
  patchState: <T>(key: string, field: string, value: unknown) =>
    jsonFetch<{ ok: boolean; value: T }>(`/api/state/${encodeURIComponent(key)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field, value }),
    }),
  testAlert: (channel: string, url: string) =>
    jsonFetch<{ ok: boolean }>('/api/alerts/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, url }),
    }),
  exportBundleUrl: () => `/api/backup/export?csrf=${encodeURIComponent(getSyncCsrfToken())}`,
  importBundle: (bundle: unknown) =>
    jsonFetch<{ ok: boolean; imported_nodes: number }>('/api/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bundle),
    }),
  getAiConfig: () => jsonFetch<AiConfigPublic>('/api/ai/config'),
  revealAiToken: () => jsonFetch<{ token: string }>('/api/ai/token/reveal', { method: 'POST' }),
  setAiPolicy: (policy: string) =>
    jsonFetch<AiConfigPublic>('/api/ai/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ policy }),
    }),
  rotateAiToken: () =>
    jsonFetch<{ policy: string; token_masked: string; token: string }>('/api/ai/token/rotate', {
      method: 'POST',
    }),
  listApprovals: () => jsonFetch<AiApproval[]>('/api/ai/approvals'),
  resolveApproval: (id: string, approve: boolean) =>
    jsonFetch<AiAuditEntry>(`/api/ai/approvals/${encodeURIComponent(id)}/${approve ? 'approve' : 'reject'}`, {
      method: 'POST',
    }),
  listAudit: (limit = 50) => jsonFetch<AiAuditEntry[]>(`/api/ai/audit?limit=${limit}`),
};
