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
const knownNodeTargets = new Map<string, string>();

export function syncKnownNodeTargets(nodes: NodeItem[]) {
  knownNodeTargets.clear();
  for (const n of nodes) {
    knownNodeTargets.set(n.id, `${n.user}@${n.host}:${n.port}`);
  }
}

function readMetaCsrf(): string | null {
  const el = document.querySelector<HTMLMetaElement>('meta[name="koma-csrf"]');
  return el?.content || null;
}

function writeMetaCsrf(csrf: string) {
  const el = document.querySelector<HTMLMetaElement>('meta[name="koma-csrf"]');
  if (el) {
    el.content = csrf;
  }
}

export async function ensureCsrfToken(forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    if (cachedCsrf) return cachedCsrf;
    const fromMeta = readMetaCsrf();
    if (fromMeta) {
      cachedCsrf = fromMeta;
      return fromMeta;
    }
  } else {
    cachedCsrf = null;
    writeMetaCsrf('');
  }
  if (!bootstrapPromise) {
    bootstrapPromise = fetch('/api/auth/bootstrap', { credentials: 'same-origin', cache: 'no-store' })
      .then((r) => r.json())
      .then((d: { csrf?: string }) => {
        cachedCsrf = d.csrf || '';
        if (cachedCsrf) writeMetaCsrf(cachedCsrf);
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

function withTargetHeader(headers: Headers, nodeId?: string, explicitTarget?: string) {
  if (!nodeId) return;
  const fp = explicitTarget || knownNodeTargets.get(nodeId);
  if (fp && !headers.has('X-Koma-Target')) {
    headers.set('X-Koma-Target', fp);
  }
}

async function jsonFetch<T>(url: string, init?: RequestInit, targetNodeId?: string, explicitTarget?: string): Promise<T> {
  const csrf = url === '/api/health' ? '' : await ensureCsrfToken(false);
  const headers = new Headers(init?.headers || {});
  if (csrf) headers.set('X-Koma-Csrf', csrf);
  withTargetHeader(headers, targetNodeId, explicitTarget);

  let res = await fetch(url, { ...init, headers, credentials: 'same-origin' });
  if (res.status === 401 && url !== '/api/health') {
    const fresh = await ensureCsrfToken(true);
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
  listNodes: async () => {
    const list = await jsonFetch<NodeItem[]>('/api/nodes');
    syncKnownNodeTargets(list);
    return list;
  },
  discoverSshConfig: () => jsonFetch<SshConfigHost[]>('/api/nodes/ssh-config'),
  upsertNode: async (body: {
    id: string;
    host: string;
    port: number;
    user: string;
    key_path: string;
    spec?: string;
    overwrite?: boolean;
  }) => {
    const saved = await jsonFetch<NodeItem>('/api/nodes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    knownNodeTargets.set(saved.id, `${saved.user}@${saved.host}:${saved.port}`);
    return saved;
  },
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
  containerAction: (
    id: string,
    rt: 'podman' | 'docker',
    name: string,
    action: 'start' | 'stop' | 'restart' | 'rm',
    expectedTarget?: string,
  ) =>
    jsonFetch<ExecResp>(
      `/api/nodes/${encodeURIComponent(id)}/containers/${rt}/${encodeURIComponent(name)}/${action}`,
      { method: 'POST' },
      id,
      expectedTarget,
    ),
  containerLogs: (id: string, rt: 'podman' | 'docker', name: string, tail = 200) =>
    jsonFetch<{ logs: string }>(
      `/api/nodes/${encodeURIComponent(id)}/containers/${rt}/${encodeURIComponent(name)}/logs?tail=${tail}`,
    ),
  authLogs: (id: string) => jsonFetch<AuthLogRow[]>(`/api/nodes/${encodeURIComponent(id)}/auth-logs`),
  exec: (id: string, command: string, expectedTarget?: string) =>
    jsonFetch<ExecResp>(
      `/api/nodes/${encodeURIComponent(id)}/exec`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command }),
      },
      id,
      expectedTarget,
    ),
  execStream: async (
    id: string,
    command: string,
    onChunk: (text: string) => void,
    expectedTarget?: string,
  ): Promise<{ exit_code: number; output: string }> =>
    api.postStream(`/api/nodes/${encodeURIComponent(id)}/exec-stream`, { command }, onChunk, id, expectedTarget),
  postStream: async (
    url: string,
    payload: unknown,
    onChunk: (text: string) => void,
    id: string,
    expectedTarget?: string,
  ): Promise<{ exit_code: number; output: string }> => {
    let csrf = await ensureCsrfToken(false);
    const makeHeaders = (tok: string) => {
      const h = new Headers({ 'Content-Type': 'application/json' });
      if (tok) h.set('X-Koma-Csrf', tok);
      withTargetHeader(h, id, expectedTarget);
      return h;
    };
    let res = await fetch(url, {
      method: 'POST',
      headers: makeHeaders(csrf),
      credentials: 'same-origin',
      body: JSON.stringify(payload),
    });
    if (res.status === 401) {
      csrf = await ensureCsrfToken(true);
      res = await fetch(url, {
        method: 'POST',
        headers: makeHeaders(csrf),
        credentials: 'same-origin',
        body: JSON.stringify(payload),
      });
    }
    if (!res.ok || !res.body) {
      const errData = await res.json().catch(() => ({}));
      throw new Error((errData as { error?: string }).error || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let full = '';
    let exitCode = -1;
    let sawExitMarker = false;

    const extractMarker = () => {
      const markerIdx = full.lastIndexOf('\n__KOMA_EXIT__:');
      if (markerIdx >= 0) {
        const tail = full.slice(markerIdx);
        const m = tail.match(/\n__KOMA_EXIT__:(-?\d+)\n?/);
        if (m) {
          exitCode = parseInt(m[1], 10);
          sawExitMarker = true;
          full = full.slice(0, markerIdx);
          return true;
        }
      }
      return false;
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        full += decoder.decode();
        extractMarker();
        break;
      }
      full += decoder.decode(value, { stream: true });
      extractMarker();
      onChunk(full);
    }
    if (!sawExitMarker) {
      full = full ? `${full}\n[stream closed without exit status]` : '[stream closed without exit status]';
      onChunk(full);
      exitCode = -1;
    } else {
      onChunk(full);
    }
    return { exit_code: exitCode, output: full };
  },
  openTunnel: (id: string, local_port: number, remote_port: number, expectedTarget?: string) =>
    jsonFetch<{ url: string }>(
      `/api/nodes/${encodeURIComponent(id)}/tunnel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ local_port, remote_port }),
      },
      id,
      expectedTarget,
    ),
  sftpList: (id: string, remotePath: string) =>
    jsonFetch<SftpListResp>(
      `/api/nodes/${encodeURIComponent(id)}/sftp/list?path=${encodeURIComponent(remotePath)}`,
    ),
  sftpRead: (id: string, remotePath: string) =>
    jsonFetch<SftpReadResp>(
      `/api/nodes/${encodeURIComponent(id)}/sftp/read?path=${encodeURIComponent(remotePath)}`,
    ),
  uploadFile: async (
    id: string,
    remotePath: string,
    file: File,
    expectedTarget?: string,
    expectedResolved?: string,
  ) => {
    let csrf = await ensureCsrfToken(false);
    const makeHeaders = (tok: string) => {
      const h = new Headers();
      if (tok) h.set('X-Koma-Csrf', tok);
      withTargetHeader(h, id, expectedTarget);
      return h;
    };
    const resolvedParam = expectedResolved ? `&expected_resolved=${encodeURIComponent(expectedResolved)}` : '';
    const url = `/api/nodes/${encodeURIComponent(id)}/sftp/upload?path=${encodeURIComponent(remotePath)}${resolvedParam}`;
    let res = await fetch(url, {
      method: 'POST',
      headers: makeHeaders(csrf),
      credentials: 'same-origin',
      body: file,
    });
    if (res.status === 401) {
      csrf = await ensureCsrfToken(true);
      res = await fetch(url, {
        method: 'POST',
        headers: makeHeaders(csrf),
        credentials: 'same-origin',
        body: file,
      });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    return data as { ok: boolean; bytes: number };
  },
  downloadUrl: (id: string, remotePath: string, expectedTarget?: string) => {
    const csrf = getSyncCsrfToken();
    const fp = expectedTarget || knownNodeTargets.get(id) || '';
    const targetParam = fp ? `&expected_target=${encodeURIComponent(fp)}` : '';
    return `/api/nodes/${encodeURIComponent(id)}/sftp/download?path=${encodeURIComponent(remotePath)}&csrf=${encodeURIComponent(csrf)}${targetParam}`;
  },
  ptyWsUrl: async (id: string, cols: number, rows: number, expectedTarget?: string) => {
    const csrf = await ensureCsrfToken();
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const fp = expectedTarget || knownNodeTargets.get(id) || '';
    const targetParam = fp ? `&expected_target=${encodeURIComponent(fp)}` : '';
    return `${proto}//${window.location.host}/api/nodes/${encodeURIComponent(id)}/pty?cols=${cols}&rows=${rows}&csrf=${encodeURIComponent(csrf)}${targetParam}`;
  },
  getState: <T>(key: string) => jsonFetch<{ exists: boolean; value: T | null }>(`/api/state/${encodeURIComponent(key)}`),
  setState: <T>(key: string, value: T) =>
    jsonFetch<{ ok: boolean }>(`/api/state/${encodeURIComponent(key)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    }),
  patchState: <T>(key: string, field: string, value: unknown) =>
    jsonFetch<{ ok: boolean; applied?: boolean; value: T }>(`/api/state/${encodeURIComponent(key)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field, value }),
    }),
  patchReleaseEnv: <T>(
    projId: string,
    envName: string,
    envPatch: Record<string, unknown>,
    projectImage?: string,
    expectedTargetNodeId?: string,
  ) =>
    jsonFetch<{ ok: boolean; applied: boolean; value: T }>('/api/state/release_projects', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        field: projId,
        env_name: envName,
        project_image: projectImage,
        expected_target_node_id: expectedTargetNodeId,
        value: envPatch,
      }),
    }),
  probeReleaseTopology: (
    id: string,
    body: { proj_id: string; env_name: string; domain: string; blue_port: number; green_port: number },
    expectedTarget?: string,
  ) =>
    jsonFetch<{
      status: 'verified' | 'unverified' | 'error';
      reason?: string | null;
      runtime: string;
      proxy_engine: 'caddy' | 'nginx' | 'none';
      routed_port: number | null;
      disk_port: number | null;
      blue: { exists: boolean; running: boolean; image: string; http_code: number };
      green: { exists: boolean; running: boolean; image: string; http_code: number };
    }>(
      `/api/nodes/${encodeURIComponent(id)}/ops/release/probe`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      id,
      expectedTarget,
    ),
  inspectProxyOps: (id: string, engine: 'caddy' | 'nginx', expectedTarget?: string) =>
    jsonFetch<{
      installed: boolean;
      version: string;
      raw_all: string;
      dropin_hash: string;
      live_routes: Array<{
        host: string;
        upstream: string;
        https: boolean;
        sourceFile: string;
        managedByRelease: boolean;
      }>;
    }>(`/api/nodes/${encodeURIComponent(id)}/ops/proxy/${engine}`, undefined, id, expectedTarget),
  applyProxyOps: async (
    id: string,
    body: {
      engine: 'caddy' | 'nginx';
      expected_hash: string;
      staged_routes: Array<{ host: string; upstream: string; https: boolean }>;
    },
    expectedTarget?: string,
  ) => {
    const csrf = await ensureCsrfToken(false);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (csrf) headers.set('X-Koma-Csrf', csrf);
    withTargetHeader(headers, id, expectedTarget);
    const res = await fetch(`/api/nodes/${encodeURIComponent(id)}/ops/proxy/apply`, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && (data as { conflict?: boolean }).conflict) {
      return {
        ok: false as const,
        conflict: true as const,
        error: (data as { error?: string }).error || 'Remote proxy changed in another window',
        snapshot: (data as { snapshot?: unknown }).snapshot,
      };
    }
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
    return { ok: true as const, conflict: false as const, snapshot: (data as { snapshot: unknown }).snapshot };
  },
  removeProxyOps: async (
    id: string,
    body: { engine: 'caddy' | 'nginx'; expected_hash: string; host: string; upstream: string },
    expectedTarget?: string,
  ) => {
    const csrf = await ensureCsrfToken(false);
    const headers = new Headers({ 'Content-Type': 'application/json' });
    if (csrf) headers.set('X-Koma-Csrf', csrf);
    withTargetHeader(headers, id, expectedTarget);
    const res = await fetch(`/api/nodes/${encodeURIComponent(id)}/ops/proxy/remove`, {
      method: 'POST',
      headers,
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 409 && (data as { conflict?: boolean }).conflict) {
      return {
        ok: false as const,
        conflict: true as const,
        error: (data as { error?: string }).error || 'Remote proxy changed in another window',
        snapshot: (data as { snapshot?: unknown }).snapshot,
      };
    }
    if (!res.ok) {
      throw new Error((data as { error?: string }).error || `HTTP ${res.status}`);
    }
    return { ok: true as const, conflict: false as const, snapshot: (data as { snapshot: unknown }).snapshot };
  },
  rotateContainerPasswordOps: (
    id: string,
    body: {
      runtime: 'podman' | 'docker';
      container_name: string;
      kind: string;
      username: string;
      old_password: string;
      new_password: string;
      allow_ephemeral_redis?: boolean;
    },
    expectedTarget?: string,
  ) =>
    jsonFetch<{ ok: boolean; mode: 'inplace_verified' | 'recreated_verified' | 'ephemeral_live'; message: string }>(
      `/api/nodes/${encodeURIComponent(id)}/ops/container/password`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      id,
      expectedTarget,
    ),
  upsertContainerUserOps: (
    id: string,
    body: {
      runtime: 'podman' | 'docker';
      container_name: string;
      kind: string;
      admin_user: string;
      admin_password: string;
      username: string;
      password: string;
      tier: 'app' | 'admin';
      target_db?: string;
      allow_update_existing: boolean;
    },
    expectedTarget?: string,
  ) =>
    jsonFetch<{ ok: boolean }>(
      `/api/nodes/${encodeURIComponent(id)}/ops/container/user`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      id,
      expectedTarget,
    ),
  deployComposeOps: (
    id: string,
    body: { runtime: 'podman' | 'docker'; stack_name: string; yaml: string; allow_overwrite: boolean },
    expectedTarget?: string,
  ) =>
    jsonFetch<{ ok: boolean }>(
      `/api/nodes/${encodeURIComponent(id)}/ops/compose/deploy`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      id,
      expectedTarget,
    ),
  testAlert: (channel: string, url: string) =>
    jsonFetch<{ ok: boolean }>('/api/alerts/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channel, url }),
    }),
  exportBundleUrl: (includeSecrets = false) =>
    `/api/backup/export?include_secrets=${includeSecrets ? 'true' : 'false'}&csrf=${encodeURIComponent(getSyncCsrfToken())}`,
  importBundle: (bundle: unknown, mode: 'merge' | 'replace' = 'merge') =>
    jsonFetch<{ ok: boolean; imported_nodes: number; skipped_nodes?: number; mode?: string }>(
      `/api/backup/import?mode=${encodeURIComponent(mode)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle),
      },
    ),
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
