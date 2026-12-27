import { useEffect, useRef, useState } from 'react';
import { ChevronRight, Copy, ExternalLink, Folder, KeyRound, Plus, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import { clearTask, startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import { ContainerAccessModal, detectManagedKind } from '../modals/ContainerAccessModal';
import { nodeSignature, nodeTargetFingerprint, type ContainerInfo, type NodeItem } from '../types/koma';

interface RuntimePageProps {
  runtime: 'podman' | 'docker';
  node: NodeItem | null;
  onOpenLogs: (title: string, fetcher: (tail: number) => Promise<string>) => void;
  toast: (msg: string) => void;
}

type SubTab = 'containers' | 'compose' | 'images' | 'networks' | 'volumes';

const KNOWN_UI_PORTS = [15672, 9001, 8848, 3000, 3001, 5540, 8888, 9090, 9443];

const INSTALL_CMDS: Record<'podman' | 'docker', string> = {
  podman:
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns && (systemctl enable --now podman-restart.service >/dev/null 2>&1 || true)',
  docker: 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker',
};

const RUN_PRESETS = [
  { key: 'nginx', name: 'nginx-edge', img: 'nginx:1.27-alpine', port: '127.0.0.1:8090:80', env: '' },
  { key: 'redis', name: 'redis7', img: 'redis:7.4-alpine', port: '127.0.0.1:6379:6379', env: '' },
  { key: 'uptime', name: 'uptime-kuma', img: 'louislam/uptime-kuma:1', port: '127.0.0.1:3001:3001', env: '' },
];

function extractHostPorts(portsStr: string): number[] {
  if (!portsStr || portsStr === '—') return [];
  const set = new Set<number>();
  // Match single port mappings (`:9001->`) AND range mappings (`:9000-9001->`) emitted by Podman
  const rangeMatches = portsStr.matchAll(/(?::|\b)(\d{2,5})-(\d{2,5})->/g);
  for (const m of rangeMatches) {
    const start = parseInt(m[1], 10);
    const end = parseInt(m[2], 10);
    if (start > 0 && end >= start && end - start <= 16) {
      for (let p = start; p <= end; p++) set.add(p);
    }
  }
  const matches = portsStr.matchAll(/(?::|\b)(\d{2,5})->/g);
  for (const m of matches) {
    const n = parseInt(m[1], 10);
    if (n > 0 && n <= 65535) set.add(n);
  }
  return Array.from(set).sort((a, b) => a - b);
}

function detectGuiPort(ports: string): number | null {
  const hostPorts = extractHostPorts(ports);
  for (const p of KNOWN_UI_PORTS) {
    if (hostPorts.includes(p)) return p;
  }
  for (const p of KNOWN_UI_PORTS) {
    if (new RegExp(`(?::|-|\\b)${p}\\b`).test(ports || '')) return p;
  }
  return null;
}

function containerStatusDot(c: ContainerInfo): string {
  if (!c.up) return 'dot-off';
  const h = (c.health || '').toLowerCase();
  const s = (c.status || '').toLowerCase();
  if (h === 'unhealthy' || s.includes('(unhealthy)')) return 'dot-error';
  if (h === 'starting' || s.includes('(health: starting)') || s.includes('(starting)')) return 'dot-warn';
  return 'dot-healthy';
}

type RuntimeCacheEntry = {
  status: 'ready' | 'missing' | 'error';
  containers: ContainerInfo[];
  errMsg: string;
};
const runtimeCache = new Map<string, RuntimeCacheEntry>();
const containerLogCache = new Map<string, string>();
const rawSubTabCache = new Map<string, string>();
const composeSubTabCache = new Map<string, string[]>();

export function clearRuntimeCache() {
  runtimeCache.clear();
}

export function RuntimePage({ runtime, node, onOpenLogs, toast }: RuntimePageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cacheKey = `${sig}:${runtime}`;
  const cached = sig ? runtimeCache.get(cacheKey) : undefined;
  const titleLabel = runtime === 'podman' ? 'Podman' : 'Docker';

  const [boundKey, setBoundKey] = useState(cacheKey);
  const [subTab, setSubTab] = useState<SubTab>('containers');
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>(
    !nodeId ? 'idle' : cached ? cached.status : 'loading',
  );
  const [errMsg, setErrMsg] = useState(cached?.errMsg || '');
  const [containers, setContainers] = useState<ContainerInfo[]>(cached?.containers || []);
  const [expandedContainer, setExpandedContainer] = useState<string | null>(null);
  const [inlineLog, setInlineLog] = useState<Record<string, string>>({});
  const [rawTabMap, setRawTabMap] = useState<Record<string, string>>({});
  const [composeMap, setComposeMap] = useState<Record<string, string[]>>({});
  const [busyOps, setBusyOps] = useState<Record<string, boolean>>({});
  const [accessContainer, setAccessContainer] = useState<ContainerInfo | null>(null);

  const [armedRmKey, setArmedRmKey] = useState<string | null>(null);

  if (boundKey !== cacheKey) {
    setBoundKey(cacheKey);
    setStatus(!nodeId ? 'idle' : cached ? cached.status : 'loading');
    setContainers(cached?.containers || []);
    setErrMsg(cached?.errMsg || '');
    setExpandedContainer(null);
    setAccessContainer(null);
    setArmedRmKey(null);
    setSubTab('containers');
  }

  const activeSubKey = `${cacheKey}:${subTab}`;
  const rawTabOut: string | null = rawTabMap[activeSubKey] ?? rawSubTabCache.get(activeSubKey) ?? null;
  const composeDirs: string[] | null = composeMap[activeSubKey] ?? composeSubTabCache.get(activeSubKey) ?? null;

  const installTaskKey = `rt-install:${cacheKey}`;
  const installTask = useTask(installTaskKey);
  const installing = Boolean(installTask?.running);
  const installLog = installTask?.log || '';
  const installPreRef = useRef<HTMLPreElement>(null);

  const [runOpen, setRunOpen] = useState(false);
  const [rName, setRName] = useState('redis7');
  const [rImg, setRImg] = useState('redis:7.4-alpine');
  const [rPort, setRPort] = useState('127.0.0.1:6379:6379');
  const [rEnv, setREnv] = useState('');

  const [composeOpen, setComposeOpen] = useState(false);

  useEffect(() => {
    setRunOpen(false);
    setComposeOpen(false);
  }, [cacheKey]);
  const [stackName, setStackName] = useState('web-stack');
  const [composeYaml, setComposeYaml] = useState(
    `services:\n  redis:\n    image: redis:7.4-alpine\n    restart: always\n    ports:\n      - "127.0.0.1:6379:6379"\n`,
  );
  const [deployingCompose, setDeployingCompose] = useState(false);

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  const loadContainers = async (forceSpinner = false, targetNode: NodeItem | null = node) => {
    if (!targetNode) {
      if (activeKeyRef.current === `:${runtime}`) setStatus('idle');
      return;
    }
    const reqSig = nodeSignature(targetNode);
    const reqKey = `${reqSig}:${runtime}`;
    const reqNodeId = targetNode.id;
    const isCurrentView = () => activeKeyRef.current === reqKey;

    if (isCurrentView()) {
      const hit = runtimeCache.get(reqKey);
      if (hit && !forceSpinner) {
        setStatus(hit.status);
        setContainers(hit.containers);
        setErrMsg(hit.errMsg);
      } else {
        setStatus('loading');
      }
    }
    try {
      const list = await api.listContainers(reqNodeId, runtime);
      runtimeCache.set(reqKey, { status: 'ready', containers: list, errMsg: '' });
      if (!isCurrentView()) return;
      setContainers(list);
      setErrMsg('');
      setStatus('ready');
    } catch (e) {
      const msg = String(e);
      const nextStatus = /command not found|no such file.*podman|no such file.*docker/i.test(msg)
        ? 'missing'
        : 'error';
      runtimeCache.set(reqKey, { status: nextStatus, containers: [], errMsg: msg });
      if (!isCurrentView()) return;
      setErrMsg(msg);
      setContainers([]);
      setStatus(nextStatus);
    }
  };

  const loadSubTab = async (tab: Exclude<SubTab, 'containers'>) => {
    if (!node) return;
    const reqKey = `${sig}:${runtime}`;
    const subKey = `${reqKey}:${tab}`;
    const reqNodeId = node.id;
    if (tab === 'compose') {
      const res = await api
        .exec(
          reqNodeId,
          'mkdir -p /srv/compose && find /srv/compose -maxdepth 2 \\( -name "compose.yaml" -o -name "docker-compose.yml" \\) 2>/dev/null | sort',
        )
        .catch(() => ({ stdout: '', stderr: '', exit_code: 1, duration_ms: 0 }));
      if (activeKeyRef.current !== reqKey) return;
      const dirs = res.stdout
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      composeSubTabCache.set(subKey, dirs);
      setComposeMap((m) => ({ ...m, [subKey]: dirs }));
      return;
    }
    const cmd =
      tab === 'images'
        ? `${runtime} images`
        : tab === 'networks'
          ? `${runtime} network ls`
          : `${runtime} volume ls`;
    const res = await api.exec(reqNodeId, cmd).catch((e) => ({ stdout: '', stderr: String(e) }));
    if (activeKeyRef.current !== reqKey) return;
    const out = (res.stdout || res.stderr || '(empty)').trim();
    rawSubTabCache.set(subKey, out);
    setRawTabMap((m) => ({ ...m, [subKey]: out }));
  };

  const handleRefresh = () => {
    loadContainers(false);
    if (status === 'ready' && subTab !== 'containers') {
      loadSubTab(subTab);
    }
  };

  useEffect(() => {
    setArmedRmKey(null);
    setExpandedContainer(null);
    setSubTab('containers');
    if (installTask?.running) {
      setStatus('missing');
      return;
    }
    loadContainers();
  }, [cacheKey, installTask?.running]);

  useEffect(() => {
    if (installPreRef.current) {
      installPreRef.current.scrollTop = installPreRef.current.scrollHeight;
    }
  }, [installLog]);

  useEffect(() => {
    if (status === 'ready' && subTab !== 'containers') loadSubTab(subTab);
  }, [subTab, status, cacheKey]);

  const toggleExpandContainer = async (name: string) => {
    if (expandedContainer === name) {
      setExpandedContainer(null);
      return;
    }
    const logKey = `${cacheKey}:${name}`;
    const hit = containerLogCache.get(logKey);
    if (hit !== undefined && inlineLog[logKey] === undefined) {
      setInlineLog((m) => ({ ...m, [logKey]: hit }));
    }
    setExpandedContainer(name);
    if (!node) return;
    const reqKey = cacheKey;
    try {
      const res = await api.containerLogs(node.id, runtime, name, 25);
      if (activeKeyRef.current !== reqKey) return;
      const out = res.logs.trim() || '(no log output)';
      containerLogCache.set(logKey, out);
      setInlineLog((m) => ({ ...m, [logKey]: out }));
    } catch (e) {
      if (activeKeyRef.current !== reqKey) return;
      const out = `Error: ${String(e)}`;
      containerLogCache.set(logKey, out);
      setInlineLog((m) => ({ ...m, [logKey]: out }));
    }
  };

  const handleInstall = async () => {
    if (!node || installing) return;
    const reqNodeId = node.id;
    const reqKey = cacheKey;
    await startStreamingTask({
      key: installTaskKey,
      tab: runtime,
      label: `Install ${titleLabel} · ${reqNodeId}`,
      nodeId: reqNodeId,
      command: INSTALL_CMDS[runtime],
      headerLine: `$ ${INSTALL_CMDS[runtime]}\nStreaming live installation on ${reqNodeId}…\n\n`,
      onFinish: async (res) => {
        if (res.exit_code === 0) {
          try {
            const list = await api.listContainers(reqNodeId, runtime);
            runtimeCache.set(reqKey, { status: 'ready', containers: list, errMsg: '' });
            if (activeKeyRef.current === reqKey) {
              setContainers(list);
              setErrMsg('');
              setStatus('ready');
            }
          } catch {
            runtimeCache.delete(reqKey);
          }
          clearTask(installTaskKey);
          toast(`Installed ${titleLabel} on ${reqNodeId}`);
        } else {
          toast(`${titleLabel} installation failed`);
        }
      },
    });
  };

  const handleAction = async (name: string, act: 'start' | 'stop' | 'restart' | 'rm') => {
    if (!node) return;
    const actionNode = node;
    const actionKey = `${nodeSignature(actionNode)}:${runtime}`;
    const rmKey = `${actionKey}:${name}`;
    if (act === 'rm' && armedRmKey !== rmKey) {
      setArmedRmKey(rmKey);
      window.setTimeout(() => setArmedRmKey((cur) => (cur === rmKey ? null : cur)), 3200);
      return;
    }
    setArmedRmKey(null);
    const containerLockKey = `${actionKey}:${name}`;
    const opKey = `${containerLockKey}:${act}`;
    if (busyOps[containerLockKey]) return;
    setBusyOps((prev) => ({ ...prev, [containerLockKey]: true, [opKey]: true }));
    try {
      const res = await api.containerAction(
        actionNode.id,
        runtime,
        name,
        act,
        nodeTargetFingerprint(actionNode),
      );
      if (res.exit_code !== 0) {
        toast(`Failed: ${(res.stderr || res.stdout || act).trim().slice(0, 80)}`);
      }
      await loadContainers(false, actionNode);
    } catch (e) {
      toast(`Failed: ${String(e)}`);
    } finally {
      setBusyOps((prev) => {
        const next = { ...prev };
        delete next[containerLockKey];
        delete next[opKey];
        return next;
      });
    }
  };

  const launchGui = async (name: string, port: number, up: boolean) => {
    if (!node) return;
    if (!up) {
      toast(`${name} is stopped`);
      return;
    }
    try {
      const { url } = await api.openTunnel(node.id, port, port, nodeTargetFingerprint(node));
      window.open(url, '_blank');
    } catch (e) {
      toast(`Tunnel failed: ${String(e)}`);
    }
  };

  const buildRunCmd = () => {
    const cleanName = (rName.trim() || 'app').replace(/[^a-zA-Z0-9._-]/g, '');
    const parts = [runtime, 'run -d --restart=always', `--name ${cleanName}`];
    if (rPort.trim()) parts.push(`-p '${rPort.trim().replace(/'/g, '')}'`);
    if (rEnv.trim()) parts.push(`-e '${rEnv.trim().replace(/'/g, '')}'`);
    parts.push(rImg.trim() || 'alpine:3.20');
    return parts.join(' ');
  };

  const execQuickRun = async () => {
    if (!node) return;
    const cmd = buildRunCmd();
    setRunOpen(false);
    const res = await api.exec(node.id, cmd);
    if (res.exit_code !== 0) {
      toast(`Failed: ${(res.stderr || res.stdout).trim().slice(0, 70)}`);
    }
    loadContainers();
  };

  const [composeExistsWarn, setComposeExistsWarn] = useState(false);
  const [confirmComposeOverwrite, setConfirmComposeOverwrite] = useState(false);

  const deployComposeStack = async () => {
    if (!node || deployingCompose) return;
    const cleanStack = stackName.trim().replace(/[^a-zA-Z0-9._-]/g, '');
    if (!cleanStack) return;
    setDeployingCompose(true);
    try {
      // P1-13: Safe atomic Compose stack deployment with overwrite check and automatic backup rollback on invalid YAML!
      await api.deployComposeOps(
        node.id,
        {
          runtime,
          stack_name: cleanStack,
          yaml: composeYaml,
          allow_overwrite: confirmComposeOverwrite,
        },
        nodeTargetFingerprint(node),
      );
      setComposeExistsWarn(false);
      setConfirmComposeOverwrite(false);
      setComposeOpen(false);
      loadContainers(false);
      if (subTab === 'compose') loadSubTab('compose');
    } catch (e) {
      const msg = String(e);
      if (msg.includes('ERR_STACK_EXISTS')) {
        setComposeExistsWarn(true);
        toast(`Compose stack '${cleanStack}' already exists — confirm overwrite to replace it`);
      } else {
        toast(`Compose failed: ${msg.replace(/^Error:\s*/i, '').slice(0, 90)}`);
      }
    } finally {
      setDeployingCompose(false);
    }
  };

  const actComposeFile = async (filePath: string, op: 'up -d' | 'down') => {
    if (!node) return;
    const dir = filePath.replace(/\/[^/]+$/, '') || '/';
    const fileName = (filePath.split('/').pop() || 'compose.yaml').replace(/'/g, '');
    const cmd =
      runtime === 'podman'
        ? `cd '${dir}' && (podman-compose -f '${fileName}' ${op} || podman compose -f '${fileName}' ${op})`
        : `cd '${dir}' && (docker compose -f '${fileName}' ${op} || docker-compose -f '${fileName}' ${op})`;
    const res = await api.exec(node.id, cmd);
    if (res.exit_code !== 0) {
      toast(`Failed: ${(res.stderr || res.stdout).trim().slice(0, 70)}`);
    }
    loadContainers(false);
  };

  if (!nodeId) {
    return (
      <section className="page-enter space-y-5">
        <div className="flex items-center justify-between border-b hairline pb-3 min-h-[48px]">
          <h1 className="text-lg font-bold tracking-tight">{titleLabel}</h1>
        </div>
        <div className="panel-card p-10 text-center text-xs ink-muted">Connect an SSH host first</div>
      </section>
    );
  }

  if (status === 'idle' || status === 'loading') {
    return (
      <section className="page-enter space-y-5">
        <div className="flex items-center justify-between border-b hairline pb-3 min-h-[48px]">
          <h1 className="text-lg font-bold tracking-tight">{titleLabel}</h1>
          <span className="text-xs ink-muted">Checking…</span>
        </div>
        <div className="panel-card p-8 max-w-2xl mx-auto mt-4 space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-2">
              <span className="skel block h-5 w-28" />
              <span className="skel block h-3.5 w-52" />
            </div>
            <div className="flex items-center gap-2">
              <span className="skel h-9 w-20" />
              <span className="skel h-9 w-32" />
            </div>
          </div>
          <span className="skel block h-12 w-full rounded-lg" />
        </div>
      </section>
    );
  }

  if (status === 'missing' || status === 'error') {
    return (
      <section className="page-enter space-y-5">
        <div className="flex items-center justify-between border-b hairline pb-3 min-h-[48px]">
          <h1 className="text-lg font-bold tracking-tight">{titleLabel}</h1>
          <span className="text-xs ink-muted inline-flex items-center gap-1.5">
            <span className={status === 'error' ? 'dot-danger' : 'dot-off'} />
            {status === 'missing' ? 'Not installed' : 'Connection error'}
          </span>
        </div>

        <div className="panel-card p-8 max-w-2xl mx-auto mt-4 space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-base font-bold">{titleLabel}</div>
              <div className="text-xs ink-muted mt-1">
                {status === 'missing' ? `Not installed on ${nodeId}` : errMsg}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => loadContainers(true)}
                className="btn-ghost px-3 py-2 text-xs cursor-pointer"
              >
                Retry
              </button>
              {status === 'missing' && (
                <button
                  type="button"
                  disabled={installing}
                  onClick={handleInstall}
                  className="btn-accent w-40 py-2 text-center text-xs cursor-pointer disabled:opacity-80"
                >
                  {installing ? `Installing · ${installTask?.elapsedSec ?? 0}s` : `Install ${titleLabel}`}
                </button>
              )}
            </div>
          </div>

          {status === 'missing' && !installLog && (
            <div
              className="rounded-lg p-3.5 min-h-[58px] flex items-center mono text-xs break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <span>
                <span style={{ color: 'var(--accent)', fontWeight: 700 }}>$ </span>
                {INSTALL_CMDS[runtime]}
              </span>
            </div>
          )}

          {installLog && (
            <pre
              ref={installPreRef}
              className="rounded-lg p-3.5 mono text-[11px] leading-5 max-h-72 overflow-y-auto whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {installLog}
            </pre>
          )}
        </div>
      </section>
    );
  }

  const upCount = containers.filter((c) => c.up).length;

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-bold tracking-tight">{titleLabel}</h1>
          <span className="mono text-xs ink-muted">
            {upCount} / {containers.length} running
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setComposeOpen(true)}
            className="btn-ghost px-2.5 py-1.5 inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus size={12} />
            <span>Compose</span>
          </button>
          <button
            type="button"
            onClick={() => setRunOpen(true)}
            className="btn-accent px-3 py-1.5 inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus size={12} />
            <span>Run</span>
          </button>
          <button
            type="button"
            onClick={handleRefresh}
            title="Refresh"
            className="btn-ghost p-1.5 cursor-pointer"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface text-xs">
        {(
          [
            ['containers', `Containers (${containers.length})`],
            ['compose', 'Compose'],
            ['images', 'Images'],
            ['networks', 'Networks'],
            ['volumes', 'Volumes'],
          ] as const
        ).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            onClick={() => setSubTab(k)}
            className={`${subTab === k ? 'btn-primary' : 'seg-off'} px-3 py-1 text-xs cursor-pointer`}
          >
            {lbl}
          </button>
        ))}
      </div>

      {subTab === 'containers' ? (
        <div className="sub-anim panel-card divide-y divide-[var(--line)]">
          {containers.length === 0 ? (
            <div className="py-12 text-center text-xs ink-muted">
              No containers yet — click <b>+ Run</b> or <b>+ Compose</b> to start one.
            </div>
          ) : (
            containers.map((c) => {
              const guiPort = detectGuiPort(c.ports);
              const hostPorts = extractHostPorts(c.ports);
              const managedKind = detectManagedKind(c);
              const rmKey = `${cacheKey}:${c.name}`;
              const containerBusy = Boolean(busyOps[rmKey]);
              const expanded = expandedContainer === c.name;
              const isUnhealthy = c.up && (c.health === 'unhealthy' || /\(unhealthy\)/i.test(c.status));
              const isStarting = c.up && (c.health === 'starting' || /\(health:\s*starting\)/i.test(c.status));

              return (
                <div key={c.name} className="group">
                  <div className="px-4 py-3 flex items-center justify-between gap-3 hover:bg-[var(--surface-alt)] transition-colors">
                    {/* Clickable left identity -> expands inline logs */}
                    <button
                      type="button"
                      onClick={() => toggleExpandContainer(c.name)}
                      className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <ChevronRight
                        size={13}
                        className={`ink-muted shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`}
                      />
                      <span className={`${containerStatusDot(c)} shrink-0`} />
                      <span className="font-semibold text-sm shrink-0 max-w-[190px] truncate" title={c.name}>
                        {c.name}
                      </span>
                      <span className="mono text-xs ink-muted truncate min-w-0 hidden sm:inline" title={c.image}>
                        {c.image}
                      </span>
                    </button>

                    {/* Consolidated Port / Web UI / Access targets */}
                    <div className="flex items-center gap-2 shrink-0 mono text-xs">
                      {managedKind && (
                        <button
                          type="button"
                          onClick={() => setAccessContainer(c)}
                          title="View credentials, SSH tunnel & manage accounts"
                          className="btn-ghost px-2 py-0.5 text-[11px] inline-flex items-center gap-1 cursor-pointer"
                        >
                          <KeyRound size={11} className="accent" />
                          <span>Access</span>
                        </button>
                      )}

                      {guiPort ? (
                        <button
                          type="button"
                          onClick={() => launchGui(c.name, guiPort, c.up)}
                          title={`Open Web UI over SSH tunnel (:${guiPort})`}
                          className={`${c.up ? 'gui-pill' : 'gui-pill-off'} px-2 py-0.5 text-[11px] cursor-pointer`}
                        >
                          <span>:{guiPort}</span>
                          <ExternalLink size={10} />
                        </button>
                      ) : hostPorts.length > 0 ? (
                        <span className="ink-muted text-[11px]">
                          {hostPorts.map((p) => `:${p}`).join(' ')}
                        </span>
                      ) : null}

                      <span
                        className={`text-[11px] w-28 text-right truncate hidden md:inline ${
                          isUnhealthy
                            ? 'text-danger font-semibold'
                            : isStarting
                              ? 'accent font-semibold'
                              : 'ink-muted'
                        }`}
                        title={c.status}
                      >
                        {isUnhealthy ? 'Unhealthy' : isStarting ? 'Starting…' : c.status}
                      </span>

                      {/* Fixed-width hover-revealed actions (zero column jump!) */}
                      <div
                        className={`w-[222px] flex items-center justify-end gap-1 transition-opacity ${
                          armedRmKey === rmKey || containerBusy
                            ? 'opacity-100'
                            : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                        }`}
                      >
                        {!managedKind && (
                          <button
                            type="button"
                            onClick={() => setAccessContainer(c)}
                            className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer"
                          >
                            Env
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            onOpenLogs(`${titleLabel} · ${c.name}`, async (tail) => {
                              const d = await api.containerLogs(nodeId, runtime, c.name, tail);
                              return d.logs;
                            })
                          }
                          className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer"
                        >
                          Logs
                        </button>
                        <button
                          type="button"
                          disabled={containerBusy}
                          onClick={() => handleAction(c.name, 'restart')}
                          className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-50"
                        >
                          {busyOps[`${rmKey}:restart`] ? '…' : 'Restart'}
                        </button>
                        <button
                          type="button"
                          disabled={containerBusy}
                          onClick={() => handleAction(c.name, c.up ? 'stop' : 'start')}
                          className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-50"
                        >
                          {busyOps[`${rmKey}:${c.up ? 'stop' : 'start'}`]
                            ? '…'
                            : c.up
                              ? 'Stop'
                              : 'Start'}
                        </button>
                        <button
                          type="button"
                          disabled={containerBusy}
                          onClick={() => handleAction(c.name, 'rm')}
                          className={`${
                            armedRmKey === rmKey ? 'btn-danger' : 'btn-ghost text-danger'
                          } px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-50`}
                        >
                          {busyOps[`${rmKey}:rm`] ? '…' : armedRmKey === rmKey ? 'Sure?' : '×'}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="koma-collapse" data-open={expanded}>
                    <div className="koma-collapse-inner">
                      <div className="px-9 pb-3.5 pt-2 surface-alt border-t hairline space-y-2">
                        <div className="flex items-center justify-between text-[11px] ink-muted">
                          <span className="mono">{c.image} · {c.ports || 'no published ports'}</span>
                          <div className="flex items-center gap-3">
                            <button
                              type="button"
                              onClick={() => {
                                const logKey = `${cacheKey}:${c.name}`;
                                const txt = inlineLog[logKey] ?? containerLogCache.get(logKey) ?? '';
                                if (!txt) return;
                                navigator.clipboard
                                  ?.writeText(txt)
                                  .then(() => toast('Copied container log'))
                                  .catch(() => toast('Clipboard permission denied'));
                              }}
                              className="inline-flex items-center gap-1 hover:ink cursor-pointer"
                            >
                              <Copy size={11} />
                              <span>Copy</span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                onOpenLogs(`${titleLabel} · ${c.name}`, async (tail) => {
                                  const d = await api.containerLogs(nodeId, runtime, c.name, tail);
                                  return d.logs;
                                })
                              }
                              className="hover:ink underline cursor-pointer"
                            >
                              Open full log viewer →
                            </button>
                          </div>
                        </div>
                        {(() => {
                          const logKey = `${cacheKey}:${c.name}`;
                          const logText = inlineLog[logKey] ?? containerLogCache.get(logKey);
                          return logText === undefined ? (
                            <TermSkeleton lines={5} className="h-40 p-3.5 rounded-lg" />
                          ) : (
                            <pre
                              className="h-40 p-3 rounded-lg mono text-[11px] leading-5 overflow-y-auto whitespace-pre-wrap break-all"
                              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                            >
                              {logText}
                            </pre>
                          );
                        })()}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : subTab === 'compose' ? (
        <div className="panel-card divide-y divide-[var(--line)] text-xs min-h-[224px]">
          {composeDirs === null ? (
            [0, 1, 2].map((i) => (
              <div key={i} className="px-4 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span className="skel h-3.5 w-3.5 rounded" />
                  <span className="skel h-3.5 w-52" />
                </div>
                <div className="flex items-center gap-1.5">
                  <span className="skel h-6 w-12" />
                  <span className="skel h-6 w-14" />
                </div>
              </div>
            ))
          ) : composeDirs.length === 0 ? (
            <div className="h-[224px] flex items-center justify-center px-6 text-center ink-muted">
              <span>
                No Compose stacks in <code className="mono">/srv/compose</code> — click <b>+ Compose</b> to deploy one.
              </span>
            </div>
          ) : (
            composeDirs.map((fp) => (
              <div key={fp} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Folder size={14} className="accent shrink-0" />
                  <span className="mono font-semibold truncate" title={fp}>
                    {fp}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => actComposeFile(fp, 'up -d')}
                    className="btn-ghost px-2.5 py-1 text-xs cursor-pointer"
                  >
                    Up
                  </button>
                  <button
                    type="button"
                    onClick={() => actComposeFile(fp, 'down')}
                    className="btn-ghost px-2.5 py-1 text-xs text-danger cursor-pointer"
                  >
                    Down
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="panel-card overflow-hidden">
          {rawTabOut === null ? (
            <TermSkeleton lines={6} className="h-56 p-4" />
          ) : (
            <pre
              className="p-4 mono text-xs leading-6 overflow-auto h-56"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {rawTabOut}
            </pre>
          )}
        </div>
      )}

      <Modal open={runOpen} title={`${titleLabel} · Quick Run`} onClose={() => setRunOpen(false)}>
        <div className="flex flex-col flex-1 min-h-0 gap-3 text-xs">
          <div className="shrink-0 flex flex-wrap gap-1.5">
            {RUN_PRESETS.map((p) => (
              <button
                key={p.key}
                type="button"
                onClick={() => {
                  setRName(p.name);
                  setRImg(p.img);
                  setRPort(p.port);
                  setREnv(p.env);
                }}
                className="btn-ghost px-2.5 py-1 text-xs capitalize cursor-pointer"
              >
                {p.key}
              </button>
            ))}
          </div>
          <div className="flex-1 overflow-y-auto space-y-3 min-h-0">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">Container Name</label>
                <input
                  value={rName}
                  onChange={(e) => setRName(e.target.value)}
                  className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">Image</label>
                <input
                  value={rImg}
                  onChange={(e) => setRImg(e.target.value)}
                  className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">Port Mapping</label>
                <input
                  value={rPort}
                  onChange={(e) => setRPort(e.target.value)}
                  className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">Environment</label>
                <input
                  value={rEnv}
                  onChange={(e) => setREnv(e.target.value)}
                  placeholder="KEY=VALUE"
                  className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
            <pre
              className="rounded-lg p-3 mono text-[11px] whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              $ {buildRunCmd()}
            </pre>
          </div>
          <div className="shrink-0 flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setRunOpen(false)}
              className="btn-ghost px-3 py-1.5 cursor-pointer"
            >
              Cancel
            </button>
            <button type="button" onClick={execQuickRun} className="btn-accent px-4 py-1.5 cursor-pointer">
              Run
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={composeOpen} title={`${titleLabel} · New Compose Stack`} onClose={() => setComposeOpen(false)}>
        <div className="flex flex-col flex-1 min-h-0 gap-3 text-xs">
          <div className="shrink-0">
            <label className="text-[11px] font-medium ink-muted block mb-1">Stack Directory (/srv/compose/&lt;name&gt;)</label>
            <input
              value={stackName}
              onChange={(e) => {
                setStackName(e.target.value);
                setComposeExistsWarn(false);
                setConfirmComposeOverwrite(false);
              }}
              placeholder="web-stack"
              className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          {composeExistsWarn && (
            <label className="shrink-0 p-2.5 rounded-lg bg-accent-soft border border-[var(--accent)] flex items-start gap-2 text-[11px] font-semibold cursor-pointer">
              <input
                type="checkbox"
                checked={confirmComposeOverwrite}
                onChange={(e) => setConfirmComposeOverwrite(e.target.checked)}
                className="mt-0.5"
              />
              <span>
                Stack <code className="mono">/srv/compose/{stackName.trim()}</code> already exists — back up and
                overwrite existing <code className="mono">compose.yaml</code> (auto-restores if compose up fails)
              </span>
            </label>
          )}
          <textarea
            value={composeYaml}
            onChange={(e) => setComposeYaml(e.target.value)}
            className="flex-1 min-h-0 w-full p-3 mono surface-alt border hairline focus:outline-none focus:border-[var(--accent)] resize-none"
          />
          <div className="shrink-0 flex justify-end gap-2 pt-2 border-t hairline">
            <button
              type="button"
              onClick={() => setComposeOpen(false)}
              className="btn-ghost px-3 py-1.5 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={deployingCompose || (composeExistsWarn && !confirmComposeOverwrite)}
              onClick={deployComposeStack}
              className="btn-accent px-4 py-1.5 cursor-pointer disabled:opacity-50"
            >
              {deployingCompose ? 'Deploying…' : 'Deploy Stack'}
            </button>
          </div>
        </div>
      </Modal>

      <ContainerAccessModal
        open={Boolean(accessContainer)}
        runtime={runtime}
        node={node}
        container={accessContainer}
        onClose={() => setAccessContainer(null)}
        onChanged={() => loadContainers(false)}
        toast={toast}
      />
    </section>
  );
}
