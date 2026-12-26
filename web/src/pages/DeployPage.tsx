import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { startStreamingTask, useTask } from '../api/tasks';
import { nodeSignature, type NodeItem, type TabId } from '../types/koma';

const PRESETS = [
  {
    id: 'java',
    name: 'JAVA',
    image: 'eclipse-temurin:21-jre-alpine',
    port: '8080',
    mem: '512m',
    mount: '/srv/app:/app',
    cmd: 'java -Xmx512m -jar /app/app.jar',
  },
  {
    id: 'frontend',
    name: 'FRONTEND',
    image: 'nginx:1.27-alpine',
    port: '8080',
    mem: '128m',
    mount: '/srv/web:/usr/share/nginx/html:ro',
    cmd: '',
  },
  {
    id: 'go',
    name: 'GO',
    image: 'alpine:3.20',
    port: '9090',
    mem: '128m',
    mount: '/srv/app:/app',
    cmd: '/app/server',
  },
  {
    id: 'python',
    name: 'PYTHON',
    image: 'python:3.12-slim',
    port: '8000',
    mem: '512m',
    mount: '/srv/app:/app',
    cmd: 'python -m http.server 8000 --directory /app',
  },
  {
    id: 'node',
    name: 'NODE.JS',
    image: 'node:22-alpine',
    port: '3000',
    mem: '512m',
    mount: '/srv/app:/app',
    cmd: 'node /app/server.js',
  },
  {
    id: 'image',
    name: 'IMAGE',
    image: 'nginx:1.27-alpine',
    port: '8088',
    mem: '256m',
    mount: '',
    cmd: '',
  },
];

interface DeployPageProps {
  node: NodeItem | null;
  onSwitchTab: (tab: TabId) => void;
  toast: (msg: string) => void;
}

const deployRuntimeCache = new Map<string, { podman: boolean; docker: boolean }>();

export function DeployPage({ node, onSwitchTab, toast }: DeployPageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cachedRt = sig ? deployRuntimeCache.get(sig) ?? null : null;
  const [stack, setStack] = useState('java');
  const [name, setName] = useState('app');
  const [runtime, setRuntime] = useState<'podman' | 'docker'>(
    cachedRt ? (!cachedRt.podman && cachedRt.docker ? 'docker' : 'podman') : 'podman',
  );
  const [detectedRuntimes, setDetectedRuntimes] = useState<{ podman: boolean; docker: boolean } | null>(cachedRt);
  const [image, setImage] = useState(PRESETS[0].image);
  const [port, setPort] = useState(PRESETS[0].port);
  const [mem, setMem] = useState(PRESETS[0].mem);
  const [mount, setMount] = useState(PRESETS[0].mount);
  const [cmd, setCmd] = useState(PRESETS[0].cmd);
  const deployTaskKey = `deploy:${sig}`;
  const deployTask = useTask(deployTaskKey);
  const [lastVerifyStatus, setLastVerifyStatus] = useState<'IDLE' | 'LIVE' | 'CRASHED' | 'ERR'>('IDLE');
  const status = deployTask?.running ? 'RUNNING' : lastVerifyStatus;
  const log = deployTask?.log || '$ ready';

  useEffect(() => {
    if (!node) {
      setDetectedRuntimes(null);
      return;
    }
    const reqSig = sig;
    const hit = deployRuntimeCache.get(reqSig);
    if (hit) {
      setDetectedRuntimes(hit);
      if (!hit.podman && hit.docker) setRuntime('docker');
      else if (hit.podman) setRuntime('podman');
    }
    api
      .exec(
        node.id,
        'echo "P:$(command -v podman >/dev/null 2>&1 && echo 1 || echo 0) D:$(command -v docker >/dev/null 2>&1 && echo 1 || echo 0)"',
      )
      .then((res) => {
        const podman = res.stdout.includes('P:1');
        const docker = res.stdout.includes('D:1');
        const info = { podman, docker };
        deployRuntimeCache.set(reqSig, info);
        setDetectedRuntimes(info);
        if (!podman && docker) setRuntime('docker');
        else if (podman) setRuntime('podman');
      })
      .catch(() => {});
  }, [sig]);

  const pick = (id: string) => {
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setStack(id);
    setImage(p.image);
    setPort(p.port);
    setMem(p.mem);
    setMount(p.mount);
    setCmd(p.cmd);
  };

  const cleanName = (name.trim() || 'app').replace(/[^a-zA-Z0-9._-]/g, '');
  const cleanPort = (port.trim() || '8080').replace(/[^0-9:]/g, '');
  const portPair = cleanPort.includes(':') ? cleanPort : `${cleanPort}:${cleanPort}`;
  const mountFlag = mount.trim() ? ` -v '${mount.trim().replace(/'/g, '')}'` : '';
  const fullCmd = `${runtime} rm -f ${cleanName} >/dev/null 2>&1 || true && ${runtime} run -d --restart=always --name ${cleanName} -m ${mem || '512m'}${mountFlag} -p 127.0.0.1:${portPair} ${image}${cmd.trim() ? ` ${cmd.trim()}` : ''}`;

  const runDeploy = async () => {
    if (!node || deployTask?.running) {
      if (!node) toast('ERR // ADD AN SSH NODE FIRST');
      return;
    }
    const hostDir = mount.trim().split(':')[0];
    const prep = hostDir && hostDir.startsWith('/') ? `mkdir -p '${hostDir.replace(/'/g, '')}' && ` : '';
    const verifyScript = `${prep}${fullCmd} && sleep 1.5 && STATE=$(${runtime} inspect -f '{{.State.Running}} {{.State.ExitCode}}' ${cleanName} 2>&1) && echo "INSPECT:$STATE" && ${runtime} logs --tail 25 ${cleanName} 2>&1`;

    await startStreamingTask({
      key: deployTaskKey,
      tab: 'deploy',
      label: `DEPLOY ${cleanName} · ${node.id}`,
      nodeId: node.id,
      command: verifyScript,
      headerLine: `$ ${fullCmd}\nStreaming deploy & container health verification on ${node.id}...\n\n`,
      onFinish: (res) => {
        if (res.exit_code !== 0) {
          setLastVerifyStatus('ERR');
          toast('ERR // DEPLOY COMMAND FAILED');
        } else if (res.output.includes('INSPECT:true ')) {
          setLastVerifyStatus('LIVE');
          toast(`LIVE // ${cleanName} RUNNING`);
        } else {
          setLastVerifyStatus('CRASHED');
          toast(`ERR // ${cleanName} EXITED AFTER START — CHECK LOGS`);
        }
      },
    });
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">DEPLOY</h1>
        <div className="flex items-center gap-2 mono text-xs">
          {detectedRuntimes && !detectedRuntimes.podman && !detectedRuntimes.docker && (
            <button
              type="button"
              onClick={() => onSwitchTab(runtime)}
              className="text-[10px] font-bold px-2.5 py-1 rounded bg-accent-soft hover:underline cursor-pointer"
            >
              NO RUNTIME · INSTALL {runtime.toUpperCase()} →
            </button>
          )}
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(['podman', 'docker'] as const).map((rt) => (
              <button
                key={rt}
                type="button"
                onClick={() => setRuntime(rt)}
                className={`${runtime === rt ? 'btn-primary' : 'seg-off'} w-20 py-1 text-center text-[10px] uppercase cursor-pointer`}
              >
                {rt}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-6 gap-1 p-1 rounded-xl border hairline surface mono text-xs w-full">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => pick(p.id)}
            className={`${stack === p.id ? 'btn-primary' : 'seg-off'} w-full py-2 text-center text-[11px] uppercase cursor-pointer`}
          >
            {p.name}
          </button>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
        <div className="lg:col-span-6 panel-card p-5 space-y-4 mono text-xs">
          <div className="grid grid-cols-12 gap-3">
            <div className="col-span-6">
              <label className="text-[10px] font-bold ink-muted block mb-1">NAME</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="col-span-3">
              <label className="text-[10px] font-bold ink-muted block mb-1">PORT</label>
              <input
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="col-span-3">
              <label className="text-[10px] font-bold ink-muted block mb-1">MEMORY</label>
              <input
                value={mem}
                onChange={(e) => setMem(e.target.value)}
                className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>

          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">IMAGE</label>
            <input
              value={image}
              onChange={(e) => setImage(e.target.value)}
              className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">
              HOST BIND MOUNT (UPLOAD ARTIFACT VIA SFTP FIRST, OR LEAVE BLANK)
            </label>
            <input
              value={mount}
              onChange={(e) => setMount(e.target.value)}
              placeholder="/srv/app:/app"
              className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">COMMAND (OPTIONAL)</label>
            <input
              value={cmd}
              onChange={(e) => setCmd(e.target.value)}
              className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <button
            type="button"
            disabled={status === 'RUNNING'}
            onClick={runDeploy}
            className="btn-accent w-full py-2.5 text-center text-xs uppercase tracking-wider cursor-pointer disabled:opacity-75"
          >
            {status === 'RUNNING'
              ? `DEPLOYING · ${deployTask?.elapsedSec ?? 0}S...`
              : `DEPLOY TO ${nodeId ? nodeId.toUpperCase() : 'NODE'}`}
          </button>
        </div>

        <div className="lg:col-span-6 space-y-3 mono text-xs">
          <div
            className="border strong-border rounded-xl overflow-hidden"
            style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
          >
            <div className="px-4 py-2 border-b border-white/10 flex justify-between text-[10px]">
              <span className="font-bold" style={{ color: 'var(--term-muted)' }}>
                COMMAND PREVIEW
              </span>
              <span className="font-bold accent">{runtime.toUpperCase()}</span>
            </div>
            <pre className="p-3.5 text-[11px] leading-5 whitespace-pre-wrap break-all">{fullCmd}</pre>
          </div>

          <div
            className="border strong-border rounded-xl overflow-hidden"
            style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
          >
            <div className="px-4 py-2 border-b border-white/10 flex justify-between text-[10px]">
              <span className="font-bold" style={{ color: 'var(--term-muted)' }}>
                DEPLOY & HEALTH LOG
              </span>
              <span className="font-bold accent">{status}</span>
            </div>
            <pre className="p-3.5 text-[11px] leading-5 h-52 overflow-y-auto whitespace-pre-wrap break-all">{log}</pre>
          </div>
        </div>
      </div>
    </section>
  );
}
