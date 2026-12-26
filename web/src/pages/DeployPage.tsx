import { useEffect, useState } from 'react';
import { api } from '../api/client';

const PRESETS = [
  { id: 'java', name: 'JAVA', image: 'eclipse-temurin:21-jre-alpine', port: '8080', mem: '512m', cmd: 'java -Xmx512m -jar /app/app.jar' },
  { id: 'frontend', name: 'FRONTEND', image: 'nginx:1.27-alpine', port: '80', mem: '128m', cmd: '' },
  { id: 'go', name: 'GO', image: 'alpine:3.20', port: '9090', mem: '128m', cmd: '/app/server' },
  { id: 'python', name: 'PYTHON', image: 'python:3.12-slim', port: '8000', mem: '512m', cmd: 'uvicorn main:app --host 0.0.0.0 --port 8000' },
  { id: 'node', name: 'NODE.JS', image: 'node:22-alpine', port: '3000', mem: '512m', cmd: 'node server.js' },
  { id: 'image', name: 'IMAGE', image: 'ghcr.io/user/app:latest', port: '8080', mem: '512m', cmd: '' },
];

import type { TabId } from '../types/koma';

interface DeployPageProps {
  nodeId: string;
  onSwitchTab: (tab: TabId) => void;
  toast: (msg: string) => void;
}

const deployRuntimeCache = new Map<string, { podman: boolean; docker: boolean }>();

export function DeployPage({ nodeId, onSwitchTab, toast }: DeployPageProps) {
  const cachedRt = nodeId ? deployRuntimeCache.get(nodeId) ?? null : null;
  const [stack, setStack] = useState('java');
  const [name, setName] = useState('app');
  const [runtime, setRuntime] = useState<'podman' | 'docker'>(
    cachedRt ? (!cachedRt.podman && cachedRt.docker ? 'docker' : 'podman') : 'podman',
  );
  const [detectedRuntimes, setDetectedRuntimes] = useState<{ podman: boolean; docker: boolean } | null>(cachedRt);
  const [image, setImage] = useState(PRESETS[0].image);
  const [port, setPort] = useState(PRESETS[0].port);
  const [mem, setMem] = useState(PRESETS[0].mem);
  const [cmd, setCmd] = useState(PRESETS[0].cmd);
  const [status, setStatus] = useState('IDLE');
  const [log, setLog] = useState('$ ready');

  useEffect(() => {
    if (!nodeId) {
      setDetectedRuntimes(null);
      return;
    }
    const hit = deployRuntimeCache.get(nodeId);
    if (hit) {
      setDetectedRuntimes(hit);
      if (!hit.podman && hit.docker) setRuntime('docker');
      else if (hit.podman) setRuntime('podman');
    }
    api
      .exec(
        nodeId,
        'echo "P:$(command -v podman >/dev/null 2>&1 && echo 1 || echo 0) D:$(command -v docker >/dev/null 2>&1 && echo 1 || echo 0)"',
      )
      .then((res) => {
        const podman = res.stdout.includes('P:1');
        const docker = res.stdout.includes('D:1');
        const info = { podman, docker };
        deployRuntimeCache.set(nodeId, info);
        setDetectedRuntimes(info);
        if (!podman && docker) setRuntime('docker');
        else if (podman) setRuntime('podman');
      })
      .catch(() => {});
  }, [nodeId]);

  const pick = (id: string) => {
    const p = PRESETS.find((x) => x.id === id);
    if (!p) return;
    setStack(id);
    setImage(p.image);
    setPort(p.port);
    setMem(p.mem);
    setCmd(p.cmd);
  };

  const fullCmd = `${runtime} run -d --restart=always --name ${name.trim() || 'app'} -m ${mem || '512m'} -p 127.0.0.1:${port || '8080'}:${port || '8080'} ${image}${cmd.trim() ? ` ${cmd.trim()}` : ''}`;

  const runDeploy = async () => {
    if (!nodeId) {
      toast('ERR // ADD AN SSH NODE FIRST');
      return;
    }
    setStatus('RUNNING');
    setLog(`$ ${fullCmd}\n`);
    try {
      const res = await api.exec(nodeId, fullCmd);
      setStatus(res.exit_code === 0 ? 'OK' : 'ERR');
      setLog((prev) => prev + (res.stdout || '') + (res.stderr || ''));
    } catch (e) {
      setStatus('ERR');
      setLog((prev) => prev + String(e));
    }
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
              <label className="text-[10px] font-bold ink-muted block mb-1">MEM</label>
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
            <label className="text-[10px] font-bold ink-muted block mb-1">COMMAND</label>
            <input
              value={cmd}
              onChange={(e) => setCmd(e.target.value)}
              placeholder="(image default)"
              className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <button
            type="button"
            onClick={runDeploy}
            className="btn-accent w-full py-2.5 text-xs mono tracking-[0.14em] uppercase cursor-pointer"
          >
            DEPLOY TO NODE
          </button>
        </div>

        <div className="lg:col-span-6 flex flex-col gap-4">
          <div className="panel-card overflow-hidden">
            <div className="px-4 py-2 border-b hairline flex items-center justify-between surface-alt mono text-[11px]">
              <span className="font-extrabold">EXEC SPEC</span>
              <span className="text-[10px] ink-muted">PREVIEW</span>
            </div>
            <pre className="p-3.5 mono text-[11px] leading-5 surface-alt ink-soft h-48 overflow-y-auto whitespace-pre-wrap break-all">
              $ {fullCmd}
            </pre>
          </div>
          <div
            className="flex-1 flex flex-col border strong-border rounded-xl overflow-hidden"
            style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
          >
            <div className="px-4 py-2 border-b border-white/10 flex items-center justify-between mono text-[11px]">
              <span className="font-bold" style={{ color: 'var(--term-muted)' }}>
                SSH STREAM
              </span>
              <span className="font-bold accent">{status}</span>
            </div>
            <pre className="p-4 mono text-xs leading-6 overflow-auto flex-1 min-h-[160px] whitespace-pre-wrap">
              {log}
            </pre>
          </div>
        </div>
      </div>
    </section>
  );
}
