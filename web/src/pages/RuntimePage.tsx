import { useEffect, useRef, useState } from 'react';
import { Folder } from 'lucide-react';
import { api } from '../api/client';
import { clearTask, startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { nodeSignature, type ContainerInfo, type NodeItem } from '../types/koma';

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
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns',
  docker: 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker',
};

const RUN_PRESETS = [
  { key: 'nginx', name: 'nginx-edge', img: 'nginx:1.27-alpine', port: '127.0.0.1:8090:80', env: '' },
  { key: 'redis', name: 'redis7', img: 'redis:7.4-alpine', port: '127.0.0.1:6379:6379', env: '' },
  { key: 'uptime', name: 'uptime-kuma', img: 'louislam/uptime-kuma:1', port: '127.0.0.1:3001:3001', env: '' },
];

function detectGuiPort(ports: string): number | null {
  for (const p of KNOWN_UI_PORTS) {
    if (new RegExp(`:${p}\\b`).test(ports || '')) return p;
  }
  return null;
}

type RuntimeCacheEntry = {
  status: 'ready' | 'missing' | 'error';
  containers: ContainerInfo[];
  errMsg: string;
};
const runtimeCache = new Map<string, RuntimeCacheEntry>();

export function RuntimePage({ runtime, node, onOpenLogs, toast }: RuntimePageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cacheKey = `${sig}:${runtime}`;
  const cached = sig ? runtimeCache.get(cacheKey) : undefined;

  const [subTab, setSubTab] = useState<SubTab>('containers');
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>(
    !nodeId ? 'idle' : cached ? cached.status : 'loading',
  );
  const [errMsg, setErrMsg] = useState(cached?.errMsg || '');
  const [containers, setContainers] = useState<ContainerInfo[]>(cached?.containers || []);
  const [rawTabOut, setRawTabOut] = useState('');
  const [composeDirs, setComposeDirs] = useState<string[]>([]);
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [armedRmKey, setArmedRmKey] = useState<string | null>(null);
  const installTaskKey = `rt-install:${cacheKey}`;
  const installTask = useTask(installTaskKey);
  const installing = Boolean(installTask?.running);
  const installLog = installTask?.log || '';
  const installPreRef = useRef<HTMLPreElement>(null);

  // Quick + RUN modal
  const [runOpen, setRunOpen] = useState(false);
  const [rName, setRName] = useState('redis7');
  const [rImg, setRImg] = useState('redis:7.4-alpine');
  const [rPort, setRPort] = useState('127.0.0.1:6379:6379');
  const [rEnv, setREnv] = useState('');

  // + COMPOSE modal
  const [composeOpen, setComposeOpen] = useState(false);
  const [stackName, setStackName] = useState('web-stack');
  const [composeYaml, setComposeYaml] = useState(
    `services:\n  redis:\n    image: redis:7.4-alpine\n    restart: always\n    ports:\n      - "127.0.0.1:6379:6379"\n`,
  );
  const [deployingCompose, setDeployingCompose] = useState(false);

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  const loadContainers = async (forceSpinner = false) => {
    if (!node) {
      setStatus('idle');
      return;
    }
    const reqKey = `${sig}:${runtime}`;
    const reqNodeId = node.id;
    const hit = runtimeCache.get(reqKey);
    if (hit && !forceSpinner) {
      setStatus(hit.status);
      setContainers(hit.containers);
      setErrMsg(hit.errMsg);
    } else {
      setStatus('loading');
    }
    try {
      const list = await api.listContainers(reqNodeId, runtime);
      if (activeKeyRef.current !== reqKey) return;
      runtimeCache.set(reqKey, { status: 'ready', containers: list, errMsg: '' });
      setContainers(list);
      setErrMsg('');
      setStatus('ready');
    } catch (e) {
      if (activeKeyRef.current !== reqKey) return;
      const msg = String(e);
      const nextStatus = /command not found|no such file.*podman|no such file.*docker/i.test(msg)
        ? 'missing'
        : 'error';
      runtimeCache.set(reqKey, { status: nextStatus, containers: [], errMsg: msg });
      setErrMsg(msg);
      setContainers([]);
      setStatus(nextStatus);
    }
  };

  const loadSubTab = async (tab: Exclude<SubTab, 'containers'>) => {
    if (!node) return;
    const reqKey = `${sig}:${runtime}`;
    const reqNodeId = node.id;
    if (tab === 'compose') {
      const res = await api
        .exec(
          reqNodeId,
          'mkdir -p /srv/compose && find /srv/compose -maxdepth 2 \\( -name "compose.yaml" -o -name "docker-compose.yml" \\) 2>/dev/null | sort',
        )
        .catch(() => ({ stdout: '', stderr: '', exit_code: 1, duration_ms: 0 }));
      if (activeKeyRef.current !== reqKey) return;
      setComposeDirs(
        res.stdout
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      );
      return;
    }
    setRawTabOut('Loading...');
    const cmd =
      tab === 'images'
        ? `${runtime} images`
        : tab === 'networks'
          ? `${runtime} network ls`
          : `${runtime} volume ls`;
    const res = await api.exec(reqNodeId, cmd).catch((e) => ({ stdout: '', stderr: String(e) }));
    if (activeKeyRef.current !== reqKey) return;
    setRawTabOut((res.stdout || res.stderr || '(empty)').trim());
  };

  const handleRefresh = () => {
    loadContainers(false);
    if (status === 'ready' && subTab !== 'containers') {
      loadSubTab(subTab);
    }
  };

  useEffect(() => {
    setArmedRmKey(null);
    setSubTab('containers');
    // If an install is actively running in background for this node+runtime, stay on install view!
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

  const handleInstall = async () => {
    if (!node || installing) return;
    const reqNodeId = node.id;
    const reqKey = cacheKey;
    await startStreamingTask({
      key: installTaskKey,
      tab: runtime,
      label: `${runtime.toUpperCase()} · ${reqNodeId}`,
      nodeId: reqNodeId,
      command: INSTALL_CMDS[runtime],
      headerLine: `$ ${INSTALL_CMDS[runtime]}\nStreaming live install output from ${reqNodeId}...\n\n`,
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
          toast(`INSTALLED // ${runtime.toUpperCase()} ON ${reqNodeId.toUpperCase()}`);
        } else {
          toast(`ERR // ${runtime.toUpperCase()} INSTALL FAILED`);
        }
      },
    });
  };

  const handleAction = async (name: string, act: 'start' | 'stop' | 'restart' | 'rm') => {
    if (!node) return;
    const rmKey = `${cacheKey}:${name}`;
    if (act === 'rm' && armedRmKey !== rmKey) {
      setArmedRmKey(rmKey);
      window.setTimeout(() => setArmedRmKey((cur) => (cur === rmKey ? null : cur)), 3200);
      return;
    }
    setArmedRmKey(null);
    const opKey = `${cacheKey}:${name}:${act}`;
    if (busyOp) return;
    setBusyOp(opKey);
    try {
      const res = await api.containerAction(node.id, runtime, name, act);
      if (res.exit_code === 0) {
        toast(`${runtime.toUpperCase()} ${act.toUpperCase()} // ${name}`);
      } else {
        toast(`ERR // ${(res.stderr || res.stdout || 'ACTION FAILED').trim().slice(0, 80)}`);
      }
      await loadContainers(false);
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    } finally {
      setBusyOp(null);
    }
  };

  const launchGui = async (name: string, port: number, up: boolean) => {
    if (!node) return;
    if (!up) {
      toast(`ERR // ${name.toUpperCase()} IS STOPPED`);
      return;
    }
    toast(`OPENING SSH TUNNEL :${port}...`);
    try {
      const { url } = await api.openTunnel(node.id, port, port);
      window.open(url, '_blank', 'noopener');
      toast(`SSH TUNNEL → ${url}`);
    } catch (e) {
      toast(`ERR // ${String(e)}`);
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
    toast(`RUNNING // ${rName}`);
    const res = await api.exec(node.id, cmd);
    toast(res.exit_code === 0 ? `STARTED // ${rName}` : `ERR // ${(res.stderr || res.stdout).trim().slice(0, 70)}`);
    loadContainers();
  };

  const deployComposeStack = async () => {
    if (!node || deployingCompose) return;
    const cleanStack = stackName.trim().replace(/[^a-zA-Z0-9._-]/g, '');
    if (!cleanStack) {
      toast('ERR // STACK NAME REQUIRED');
      return;
    }
    setDeployingCompose(true);
    try {
      const dir = `/srv/compose/${cleanStack}`;
      await api.exec(node.id, `mkdir -p '${dir}'`);
      const file = new File([composeYaml], 'compose.yaml', { type: 'text/yaml' });
      await api.uploadFile(node.id, `${dir}/compose.yaml`, file);
      const composeCmd =
        runtime === 'podman'
          ? `cd '${dir}' && (podman-compose up -d || podman compose up -d)`
          : `cd '${dir}' && (docker compose up -d || docker-compose up -d)`;
      const res = await api.exec(node.id, composeCmd);
      if (res.exit_code === 0) {
        toast(`COMPOSE UP // ${cleanStack}`);
        setComposeOpen(false);
        loadContainers(false);
        if (subTab === 'compose') loadSubTab('compose');
      } else {
        toast(`ERR // ${(res.stderr || res.stdout).trim().slice(0, 80)}`);
      }
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    } finally {
      setDeployingCompose(false);
    }
  };

  const actComposeFile = async (filePath: string, op: 'up -d' | 'down') => {
    if (!node) return;
    const dir = filePath.replace(/\/[^/]+$/, '');
    const cmd =
      runtime === 'podman'
        ? `cd '${dir}' && (podman-compose ${op} || podman compose ${op})`
        : `cd '${dir}' && (docker compose ${op} || docker-compose ${op})`;
    const res = await api.exec(node.id, cmd);
    toast(res.exit_code === 0 ? `COMPOSE ${op.toUpperCase()} // ${dir}` : `ERR // ${(res.stderr || res.stdout).trim().slice(0, 70)}`);
    loadContainers(false);
  };

  if (!nodeId) {
    return (
      <section className="page-enter space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
          <h1 className="text-xl font-extrabold tracking-tight uppercase">{runtime}</h1>
        </div>
        <div className="panel-card p-8 text-center mono text-xs ink-muted">SELECT OR ADD AN SSH NODE FIRST</div>
      </section>
    );
  }

  if (status === 'idle' || status === 'loading') {
    return (
      <section className="page-enter space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
          <h1 className="text-xl font-extrabold tracking-tight uppercase">{runtime}</h1>
          <span className="mono text-[11px] font-bold ink-muted inline-flex items-center gap-1.5">
            <span className="dot-live" />
            CHECKING
          </span>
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
        <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
          <h1 className="text-xl font-extrabold tracking-tight uppercase">{runtime}</h1>
          <span className="mono text-[11px] font-bold ink-muted inline-flex items-center gap-1.5">
            <span className="dot-off" />
            {status === 'missing' ? 'NOT INSTALLED' : 'SSH / DAEMON ERROR'}
          </span>
        </div>

        <div className="panel-card p-8 max-w-2xl mx-auto mt-4 space-y-5 mono">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-lg font-extrabold tracking-tight uppercase">{runtime}</div>
              <div className="text-xs ink-muted mt-1">
                {status === 'missing' ? `NOT DETECTED ON ${nodeId.toUpperCase()}` : errMsg}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => loadContainers(true)}
                className="btn-ghost px-3 py-2 text-xs uppercase cursor-pointer"
              >
                RETRY
              </button>
              {status === 'missing' && (
                <button
                  type="button"
                  disabled={installing}
                  onClick={handleInstall}
                  className="btn-accent w-40 py-2 text-center text-xs uppercase cursor-pointer disabled:opacity-75"
                >
                  {installing ? `INSTALLING · ${installTask?.elapsedSec ?? 0}S` : 'INSTALL'}
                </button>
              )}
            </div>
          </div>

          {status === 'missing' && !installLog && (
            <div
              className="rounded-lg p-3.5 text-xs break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <span style={{ color: 'var(--accent)', fontWeight: 700 }}>$ </span>
              {INSTALL_CMDS[runtime]}
            </div>
          )}

          {installLog && (
            <pre
              ref={installPreRef}
              className="rounded-lg p-3.5 text-[11px] leading-5 max-h-72 overflow-y-auto whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {installLog}
            </pre>
          )}
        </div>
      </section>
    );
  }

  const guiItems = containers
    .map((c) => ({ ...c, guiPort: detectGuiPort(c.ports) }))
    .filter((c): c is ContainerInfo & { guiPort: number } => c.guiPort !== null);
  const guiLiveCnt = guiItems.filter((c) => c.up).length;

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">{runtime}</h1>
        <div className="flex items-center gap-2 mono text-xs">
          <button
            type="button"
            onClick={handleRefresh}
            className="btn-ghost w-24 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            REFRESH
          </button>
          <button
            type="button"
            onClick={() => setComposeOpen(true)}
            className="btn-ghost px-3 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            + COMPOSE
          </button>
          <button
            type="button"
            onClick={() => setRunOpen(true)}
            className="btn-accent w-24 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            + RUN
          </button>
        </div>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-5 gap-1 p-1 rounded-xl border hairline surface mono text-xs w-full">
        {(
          [
            ['containers', `CONTAINERS (${containers.length})`],
            ['compose', 'COMPOSE'],
            ['images', 'IMAGES'],
            ['networks', 'NETWORKS'],
            ['volumes', 'VOLUMES'],
          ] as const
        ).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            onClick={() => setSubTab(k)}
            className={`${subTab === k ? 'btn-primary' : 'seg-off'} w-full py-2 text-center text-[11px] cursor-pointer`}
          >
            {lbl}
          </button>
        ))}
      </div>

      {subTab === 'containers' ? (
        <div className="sub-anim space-y-4">
          {guiItems.length > 0 && (
            <div className="panel-card overflow-hidden mono text-xs">
              <div className="px-4 py-2 border-b hairline surface-alt flex items-center justify-between">
                <span className="text-[10px] font-extrabold tracking-[0.14em] uppercase accent">WEB UI</span>
                <span className="text-[10px] font-bold ink-muted">
                  {guiLiveCnt} / {guiItems.length} LIVE
                </span>
              </div>
              <div className="p-2.5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 max-h-[132px] overflow-y-auto">
                {guiItems.map((c) => (
                  <button
                    key={c.name}
                    type="button"
                    onClick={() => launchGui(c.name, c.guiPort, c.up)}
                    title={`${c.name} · :${c.guiPort}`}
                    className={`${c.up ? 'gui-pill' : 'gui-pill-off'} h-8 justify-between px-2.5 text-[11px] min-w-0 cursor-pointer`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className={`${c.up ? 'dot-live' : 'dot-off'} shrink-0`} />
                      <span className="truncate">{c.name}</span>
                    </span>
                    <span className="shrink-0 text-[10px] opacity-80">:{c.guiPort} ↗</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="panel-card overflow-hidden">
            <table className="w-full table-fixed text-left border-collapse mono text-xs">
              <thead>
                <tr className="border-b hairline text-[10px] uppercase ink-muted surface-alt">
                  <th className="py-2.5 px-3 font-bold w-[28%]">NAME</th>
                  <th className="py-2.5 px-2.5 font-bold">IMAGE</th>
                  <th className="py-2.5 px-2.5 font-bold hidden lg:table-cell w-[20%]">PORTS</th>
                  <th className="py-2.5 px-2.5 font-bold w-[72px]">STATE</th>
                  <th className="py-2.5 px-3 font-bold text-right w-[264px]">ACTION</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {containers.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="py-8 text-center ink-muted">
                      NO CONTAINERS RUNNING — CLICK + RUN OR + COMPOSE TO LAUNCH ONE
                    </td>
                  </tr>
                ) : (
                  containers.map((c) => {
                    const gp = detectGuiPort(c.ports);
                    const rmKey = `${cacheKey}:${c.name}`;
                    return (
                      <tr
                        key={c.name}
                        className="hover:bg-[var(--surface-alt)]"
                        style={gp && c.up ? { boxShadow: 'inset 3px 0 0 var(--accent)' } : undefined}
                      >
                        <td className="py-2.5 px-3 font-bold overflow-hidden">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="truncate" title={c.name}>
                              {c.name}
                            </span>
                            {gp && (
                              <button
                                type="button"
                                onClick={() => launchGui(c.name, gp, c.up)}
                                className={`${c.up ? 'gui-pill' : 'gui-pill-off'} text-[10px] px-1.5 py-0.5 shrink-0 cursor-pointer`}
                              >
                                UI :{gp} ↗
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="py-2.5 px-2.5 ink-soft truncate" title={c.image}>
                          {c.image}
                        </td>
                        <td className="py-2.5 px-2.5 ink-muted hidden lg:table-cell truncate" title={c.ports}>
                          {c.ports || '—'}
                        </td>
                        <td className="py-2.5 px-2.5 whitespace-nowrap">
                          <span className="inline-flex items-center gap-1.5 font-bold">
                            <span className={c.up ? 'dot-live' : 'dot-off'} />
                            {c.up ? 'UP' : 'EXIT'}
                          </span>
                        </td>
                        <td className="py-2.5 px-3 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() =>
                                onOpenLogs(`${runtime.toUpperCase()} // ${nodeId}:${c.name}`, async (tail) => {
                                  const d = await api.containerLogs(nodeId, runtime, c.name, tail);
                                  return d.logs;
                                })
                              }
                              className="btn-ghost w-12 py-1 text-center text-[10px] uppercase cursor-pointer"
                            >
                              LOGS
                            </button>
                            <button
                              type="button"
                              disabled={busyOp === `${cacheKey}:${c.name}:restart`}
                              onClick={() => handleAction(c.name, 'restart')}
                              className="btn-ghost w-16 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-50"
                            >
                              {busyOp === `${cacheKey}:${c.name}:restart` ? '...' : 'RESTART'}
                            </button>
                            <button
                              type="button"
                              disabled={busyOp === `${cacheKey}:${c.name}:${c.up ? 'stop' : 'start'}`}
                              onClick={() => handleAction(c.name, c.up ? 'stop' : 'start')}
                              className={`${c.up ? 'btn-ghost' : 'btn-accent'} w-14 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-50`}
                            >
                              {busyOp === `${cacheKey}:${c.name}:${c.up ? 'stop' : 'start'}`
                                ? '...'
                                : c.up
                                  ? 'STOP'
                                  : 'START'}
                            </button>
                            <button
                              type="button"
                              disabled={busyOp === `${cacheKey}:${c.name}:rm`}
                              onClick={() => handleAction(c.name, 'rm')}
                              className={`${armedRmKey === rmKey ? 'btn-accent' : 'btn-ghost'} w-13 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-50`}
                            >
                              {busyOp === `${cacheKey}:${c.name}:rm` ? '...' : armedRmKey === rmKey ? 'SURE?' : 'RM'}
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : subTab === 'compose' ? (
        <div className="sub-anim panel-card divide-y divide-[var(--line)] mono text-xs">
          {composeDirs.length === 0 ? (
            <div className="p-8 text-center ink-muted">
              NO COMPOSE STACKS IN /srv/compose — CLICK + COMPOSE TO CREATE ONE
            </div>
          ) : (
            composeDirs.map((fp) => (
              <div key={fp} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 min-w-0">
                  <Folder size={14} className="accent shrink-0" />
                  <span className="font-bold truncate" title={fp}>
                    {fp}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => actComposeFile(fp, 'up -d')}
                    className="btn-accent px-2.5 py-1 text-[10px] uppercase cursor-pointer"
                  >
                    UP -D
                  </button>
                  <button
                    type="button"
                    onClick={() => actComposeFile(fp, 'down')}
                    className="btn-ghost px-2.5 py-1 text-[10px] uppercase cursor-pointer"
                  >
                    DOWN
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="sub-anim panel-card overflow-hidden">
          <pre
            className="p-4 mono text-xs leading-6 overflow-x-auto max-h-96"
            style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
          >
            {rawTabOut}
          </pre>
        </div>
      )}

      <Modal open={runOpen} title={`${runtime.toUpperCase()} // QUICK RUN`} onClose={() => setRunOpen(false)}>
        <div className="flex flex-col flex-1 min-h-0 gap-3 mono text-xs">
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
                className="btn-ghost px-2.5 py-1 text-[10px] uppercase cursor-pointer"
              >
                {p.key}
              </button>
            ))}
          </div>
          <div className="flex-1 overflow-y-auto space-y-3 min-h-0">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">NAME</label>
                <input
                  value={rName}
                  onChange={(e) => setRName(e.target.value)}
                  className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">IMAGE</label>
                <input
                  value={rImg}
                  onChange={(e) => setRImg(e.target.value)}
                  className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">PORTS</label>
                <input
                  value={rPort}
                  onChange={(e) => setRPort(e.target.value)}
                  className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">ENV</label>
                <input
                  value={rEnv}
                  onChange={(e) => setREnv(e.target.value)}
                  placeholder="KEY=VALUE"
                  className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
            </div>
            <pre
              className="rounded-lg p-3 text-[11px] whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              $ {buildRunCmd()}
            </pre>
          </div>
          <div className="shrink-0 flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setRunOpen(false)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button type="button" onClick={execQuickRun} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              RUN
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={composeOpen} title={`${runtime.toUpperCase()} // NEW COMPOSE STACK`} onClose={() => setComposeOpen(false)}>
        <div className="flex flex-col flex-1 min-h-0 gap-3 mono text-xs">
          <div className="shrink-0">
            <label className="text-[10px] font-bold ink-muted block mb-1">STACK FOLDER (/srv/compose/&lt;name&gt;)</label>
            <input
              value={stackName}
              onChange={(e) => setStackName(e.target.value)}
              placeholder="web-stack"
              className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <textarea
            value={composeYaml}
            onChange={(e) => setComposeYaml(e.target.value)}
            className="flex-1 min-h-0 w-full p-3 surface-alt border hairline focus:outline-none focus:border-[var(--accent)] resize-none"
          />
          <div className="shrink-0 flex justify-end gap-2 pt-2 border-t hairline">
            <button
              type="button"
              onClick={() => setComposeOpen(false)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button
              type="button"
              disabled={deployingCompose}
              onClick={deployComposeStack}
              className="btn-accent w-32 py-1.5 text-center cursor-pointer disabled:opacity-50"
            >
              {deployingCompose ? 'DEPLOYING...' : 'DEPLOY STACK'}
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
