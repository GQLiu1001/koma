import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import type { ContainerInfo } from '../types/koma';

interface RuntimePageProps {
  runtime: 'podman' | 'docker';
  nodeId: string;
  onOpenLogs: (title: string, fetcher: (tail: number) => Promise<string>) => void;
  toast: (msg: string) => void;
}

const KNOWN_UI_PORTS = [15672, 9001, 8848, 3000, 3001, 5540, 8888, 9090, 9443];

const INSTALL_CMDS: Record<'podman' | 'docker', string> = {
  podman:
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns',
  docker: 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker',
};

const RUN_PRESETS = [
  { key: 'nginx', name: 'nginx-edge', img: 'nginx:1.27-alpine', port: '127.0.0.1:8090:80', env: '' },
  { key: 'mysql', name: 'mysql8', img: 'mysql:8.0', port: '127.0.0.1:3306:3306', env: 'MYSQL_ROOT_PASSWORD=changeme' },
  { key: 'redis', name: 'redis7', img: 'redis:7.4-alpine', port: '127.0.0.1:6379:6379', env: '' },
  { key: 'rabbitmq', name: 'rabbitmq', img: 'rabbitmq:4.0-management-alpine', port: '127.0.0.1:15672:15672', env: 'RABBITMQ_DEFAULT_USER=admin' },
  { key: 'minio', name: 'minio', img: 'quay.io/minio/minio:RELEASE', port: '127.0.0.1:9001:9001', env: 'MINIO_ROOT_USER=admin' },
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

export function RuntimePage({ runtime, nodeId, onOpenLogs, toast }: RuntimePageProps) {
  const cacheKey = `${nodeId}:${runtime}`;
  const cached = nodeId ? runtimeCache.get(cacheKey) : undefined;

  const [subTab, setSubTab] = useState<'containers' | 'images' | 'networks' | 'volumes'>('containers');
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>(
    !nodeId ? 'idle' : cached ? cached.status : 'loading',
  );
  const [errMsg, setErrMsg] = useState(cached?.errMsg || '');
  const [containers, setContainers] = useState<ContainerInfo[]>(cached?.containers || []);
  const [rawTabOut, setRawTabOut] = useState('');
  const [installing, setInstalling] = useState(false);
  const [installLog, setInstallLog] = useState('');
  const [busyOp, setBusyOp] = useState<string | null>(null);
  const [armedRm, setArmedRm] = useState<string | null>(null);

  // Quick + RUN modal
  const [runOpen, setRunOpen] = useState(false);
  const [rName, setRName] = useState('redis7');
  const [rImg, setRImg] = useState('redis:7.4-alpine');
  const [rPort, setRPort] = useState('127.0.0.1:6379:6379');
  const [rEnv, setREnv] = useState('');

  const loadContainers = async (forceSpinner = false) => {
    if (!nodeId) {
      setStatus('idle');
      return;
    }
    const key = `${nodeId}:${runtime}`;
    const hit = runtimeCache.get(key);
    if (hit && !forceSpinner) {
      setStatus(hit.status);
      setContainers(hit.containers);
      setErrMsg(hit.errMsg);
    } else {
      setStatus('loading');
    }
    try {
      const list = await api.listContainers(nodeId, runtime);
      runtimeCache.set(key, { status: 'ready', containers: list, errMsg: '' });
      setContainers(list);
      setErrMsg('');
      setStatus('ready');
    } catch (e) {
      const msg = String(e);
      const nextStatus = /not found|no such file/i.test(msg) ? 'missing' : 'error';
      runtimeCache.set(key, { status: nextStatus, containers: [], errMsg: msg });
      setErrMsg(msg);
      setContainers([]);
      setStatus(nextStatus);
    }
  };

  const loadSubTab = async (tab: 'images' | 'networks' | 'volumes') => {
    if (!nodeId) return;
    setRawTabOut('Loading...');
    const cmd =
      tab === 'images'
        ? `${runtime} images`
        : tab === 'networks'
          ? `${runtime} network ls`
          : `${runtime} volume ls`;
    const res = await api.exec(nodeId, cmd).catch(() => ({ stdout: '', stderr: 'SSH error' }));
    setRawTabOut((res.stdout || res.stderr || '(empty)').trim());
  };

  useEffect(() => {
    setInstallLog('');
    setSubTab('containers');
    loadContainers();
  }, [runtime, nodeId]);

  useEffect(() => {
    if (status === 'ready' && subTab !== 'containers') loadSubTab(subTab);
  }, [subTab, status]);

  const handleInstall = async () => {
    if (!nodeId || installing) return;
    setInstalling(true);
    setInstallLog(`$ ${INSTALL_CMDS[runtime]}\nInstalling on ${nodeId} (20-60s)...`);
    try {
      const res = await api.exec(nodeId, INSTALL_CMDS[runtime]);
      if (res.exit_code === 0) {
        toast(`INSTALLED // ${runtime.toUpperCase()}`);
        loadContainers();
      } else {
        setInstallLog(`${res.stdout}\n${res.stderr}`);
        toast(`ERR // ${runtime.toUpperCase()} INSTALL FAILED`);
      }
    } finally {
      setInstalling(false);
    }
  };

  const handleAction = async (name: string, act: 'start' | 'stop' | 'restart' | 'rm') => {
    if (act === 'rm' && armedRm !== name) {
      setArmedRm(name);
      window.setTimeout(() => setArmedRm((cur) => (cur === name ? null : cur)), 3200);
      return;
    }
    setArmedRm(null);
    const opKey = `${name}:${act}`;
    if (busyOp) return;
    setBusyOp(opKey);
    try {
      await api.containerAction(nodeId, runtime, name, act);
      toast(`${runtime.toUpperCase()} ${act.toUpperCase()} // ${name}`);
      await loadContainers();
    } finally {
      setBusyOp(null);
    }
  };

  const launchGui = async (name: string, port: number, up: boolean) => {
    if (!up) {
      toast(`ERR // ${name.toUpperCase()} IS STOPPED`);
      return;
    }
    toast(`OPENING SSH TUNNEL :${port}...`);
    try {
      const { url } = await api.openTunnel(nodeId, port, port);
      window.open(url, '_blank', 'noopener');
      toast(`SSH TUNNEL → ${url}`);
    } catch {
      toast('ERR // TUNNEL FAILED');
    }
  };

  const buildRunCmd = () => {
    const parts = [runtime, 'run -d --restart=always', `--name ${rName.trim() || 'app'}`];
    if (rPort.trim()) parts.push(`-p ${rPort.trim()}`);
    if (rEnv.trim()) parts.push(`-e ${rEnv.trim()}`);
    parts.push(rImg.trim() || 'alpine:3.20');
    return parts.join(' ');
  };

  const execQuickRun = async () => {
    const cmd = buildRunCmd();
    setRunOpen(false);
    toast(`RUNNING // ${rName}`);
    const res = await api.exec(nodeId, cmd);
    toast(res.exit_code === 0 ? `STARTED // ${rName}` : `ERR // ${res.stderr.slice(0, 60)}`);
    loadContainers();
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
            {status === 'missing' ? 'NOT INSTALLED' : 'UNAVAILABLE'}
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
              <button
                type="button"
                disabled={installing}
                onClick={handleInstall}
                className="btn-accent w-32 py-2 text-center text-xs uppercase cursor-pointer"
              >
                {installing ? 'INSTALLING...' : 'INSTALL'}
              </button>
            </div>
          </div>

          <div
            className="rounded-lg p-3.5 text-xs break-all"
            style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
          >
            <span style={{ color: 'var(--accent)', fontWeight: 700 }}>$ </span>
            {INSTALL_CMDS[runtime]}
          </div>

          {installLog && (
            <pre
              className="rounded-lg p-3.5 text-[11px] leading-5 max-h-56 overflow-y-auto whitespace-pre-wrap break-all"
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
            onClick={() => loadContainers(false)}
            className="btn-ghost w-24 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            REFRESH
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

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-xl border hairline surface mono text-xs w-full">
        {(
          [
            ['containers', `CONTAINERS (${containers.length})`],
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
                      NO CONTAINERS RUNNING — CLICK + RUN TO LAUNCH ONE
                    </td>
                  </tr>
                ) : (
                  containers.map((c) => {
                    const gp = detectGuiPort(c.ports);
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
                                onOpenLogs(`${runtime.toUpperCase()} // ${c.name}`, async (tail) => {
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
                              disabled={busyOp === `${c.name}:restart`}
                              onClick={() => handleAction(c.name, 'restart')}
                              className="btn-ghost w-16 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-50"
                            >
                              {busyOp === `${c.name}:restart` ? '...' : 'RESTART'}
                            </button>
                            <button
                              type="button"
                              disabled={busyOp === `${c.name}:${c.up ? 'stop' : 'start'}`}
                              onClick={() => handleAction(c.name, c.up ? 'stop' : 'start')}
                              className={`${c.up ? 'btn-ghost' : 'btn-accent'} w-14 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-50`}
                            >
                              {busyOp === `${c.name}:${c.up ? 'stop' : 'start'}` ? '...' : c.up ? 'STOP' : 'START'}
                            </button>
                            <button
                              type="button"
                              disabled={busyOp === `${c.name}:rm`}
                              onClick={() => handleAction(c.name, 'rm')}
                              className={`${armedRm === c.name ? 'btn-accent' : 'btn-ghost'} w-13 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-50`}
                            >
                              {busyOp === `${c.name}:rm` ? '...' : armedRm === c.name ? 'SURE?' : 'RM'}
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
            <button type="button" onClick={() => setRunOpen(false)} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
              CANCEL
            </button>
            <button type="button" onClick={execQuickRun} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              RUN
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
