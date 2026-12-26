import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { api } from '../api/client';
import { startStreamingTask, useTask } from '../api/tasks';
import { nodeSignature, type NodeItem, type TabId } from '../types/koma';

const PRESETS = [
  {
    id: 'java',
    name: 'Java',
    image: 'eclipse-temurin:21-jre-alpine',
    port: '8080',
    mem: '512m',
    mount: '/srv/app:/app',
    cmd: 'java -Xmx512m -jar /app/app.jar',
  },
  {
    id: 'frontend',
    name: 'Frontend',
    image: 'nginx:1.27-alpine',
    port: '8080',
    mem: '128m',
    mount: '/srv/web:/usr/share/nginx/html:ro',
    cmd: '',
  },
  {
    id: 'go',
    name: 'Go',
    image: 'alpine:3.20',
    port: '9090',
    mem: '128m',
    mount: '/srv/app:/app',
    cmd: '/app/server',
  },
  {
    id: 'python',
    name: 'Python',
    image: 'python:3.12-slim',
    port: '8000',
    mem: '512m',
    mount: '/srv/app:/app',
    cmd: 'python -m http.server 8000 --directory /app',
  },
  {
    id: 'node',
    name: 'Node.js',
    image: 'node:22-alpine',
    port: '3000',
    mem: '512m',
    mount: '/srv/app:/app',
    cmd: 'node /app/server.js',
  },
  {
    id: 'image',
    name: 'Image',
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
  const [existingContainers, setExistingContainers] = useState<string[]>([]);
  const [armedReplaceKey, setArmedReplaceKey] = useState<string | null>(null);
  const deployTaskKey = `deploy:${sig}`;
  const deployTask = useTask(deployTaskKey);
  const [lastVerifyStatus, setLastVerifyStatus] = useState<'Idle' | 'Live' | 'Exited' | 'Failed'>('Idle');
  const status = deployTask?.running ? 'Running' : lastVerifyStatus;
  const log = deployTask?.log || '$ ready';

  useEffect(() => {
    setArmedReplaceKey(null);
    if (!node) {
      setDetectedRuntimes(null);
      setExistingContainers([]);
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
        'echo "P:$(command -v podman >/dev/null 2>&1 && echo 1 || echo 0) D:$(command -v docker >/dev/null 2>&1 && echo 1 || echo 0)"; (podman ps -a --format "C:{{.Names}}" 2>/dev/null || docker ps -a --format "C:{{.Names}}" 2>/dev/null || true)',
      )
      .then((res) => {
        const podman = res.stdout.includes('P:1');
        const docker = res.stdout.includes('D:1');
        const info = { podman, docker };
        deployRuntimeCache.set(reqSig, info);
        setDetectedRuntimes(info);
        if (!podman && docker) setRuntime('docker');
        else if (podman) setRuntime('podman');
        const names = res.stdout
          .split('\n')
          .filter((l) => l.startsWith('C:'))
          .map((l) => l.slice(2).trim())
          .filter(Boolean);
        setExistingContainers(names);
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
  const safeImage = (image.trim() || 'alpine:3.20').replace(/'/g, '');
  const mountFlag = mount.trim() ? ` -v '${mount.trim().replace(/'/g, '')}'` : '';
  const runCmdBody = `${runtime} run -d --restart=always --network koma-net --name ${cleanName} -m ${mem || '512m'}${mountFlag} -p 127.0.0.1:${portPair} '${safeImage}'${cmd.trim() ? ` ${cmd.trim()}` : ''}`;
  const fullCmd = `(${runtime} image inspect '${safeImage}' >/dev/null 2>&1 || ${runtime} pull '${safeImage}') && (${runtime} network inspect koma-net >/dev/null 2>&1 || ${runtime} network create koma-net >/dev/null 2>&1 || true) && ${runCmdBody}`;
  const willReplaceExisting = existingContainers.includes(cleanName);
  const replaceConfirmKey = `${sig}:${runtime}:${cleanName}`;

  const runDeploy = async () => {
    if (!node || deployTask?.running) {
      if (!node) toast('Connect an SSH host first');
      return;
    }
    if (willReplaceExisting && armedReplaceKey !== replaceConfirmKey) {
      setArmedReplaceKey(replaceConfirmKey);
      toast(`Container '${cleanName}' already exists on ${node.id} — click again to confirm safe replacement`);
      return;
    }
    setArmedReplaceKey(null);
    const targetNode = node;
    const hostDir = mount.trim().split(':')[0];
    const prep = hostDir && hostDir.startsWith('/') ? `mkdir -p '${hostDir.replace(/'/g, '')}'` : 'true';
    const prevBak = `${cleanName}-koma-prev`;

    // Pull image BEFORE stopping existing container, and automatically roll back to previous container if new instance fails!
    const verifyScript = [
      'set -e',
      prep,
      `(${runtime} network inspect koma-net >/dev/null 2>&1 || ${runtime} network create koma-net >/dev/null 2>&1 || true)`,
      `echo "Verifying / pulling image ${safeImage}..."`,
      `${runtime} image inspect '${safeImage}' >/dev/null 2>&1 || ${runtime} pull '${safeImage}'`,
      `HAD_PREV=0`,
      `if ${runtime} container inspect '${cleanName}' >/dev/null 2>&1; then`,
      `  HAD_PREV=1`,
      `  ${runtime} rm -f '${prevBak}' >/dev/null 2>&1 || true`,
      `  ${runtime} stop '${cleanName}' >/dev/null 2>&1 || true`,
      `  ${runtime} rename '${cleanName}' '${prevBak}'`,
      `fi`,
      `if ! ${runCmdBody}; then`,
      `  if [ "$HAD_PREV" -eq 1 ]; then`,
      `    echo "Launch failed — restoring previous '${cleanName}' container..."`,
      `    ${runtime} rm -f '${cleanName}' >/dev/null 2>&1 || true`,
      `    ${runtime} rename '${prevBak}' '${cleanName}' && ${runtime} start '${cleanName}' || true`,
      `  fi`,
      `  exit 15`,
      `fi`,
      'sleep 1.5',
      `STATE=$(${runtime} inspect -f '{{.State.Running}} {{.State.ExitCode}}' '${cleanName}' 2>&1 || echo "false 1")`,
      'echo "INSPECT:$STATE"',
      `${runtime} logs --tail 80 '${cleanName}' 2>&1 || true`,
      'case "$STATE" in',
      '  true*)',
      `    if [ "$HAD_PREV" -eq 1 ]; then ${runtime} rm -f '${prevBak}' >/dev/null 2>&1 || true; fi`,
      '    ;;',
      '  *)',
      `    if [ "$HAD_PREV" -eq 1 ]; then`,
      `      echo "New container exited immediately — restoring previous '${cleanName}' container..."`,
      `      ${runtime} rm -f '${cleanName}' >/dev/null 2>&1 || true`,
      `      ${runtime} rename '${prevBak}' '${cleanName}' && ${runtime} start '${cleanName}' || true`,
      `    fi`,
      '    exit 16',
      '    ;;',
      'esac',
    ].join('\n');

    await startStreamingTask({
      key: deployTaskKey,
      tab: 'deploy',
      label: `Deploy ${cleanName} · ${targetNode.id}`,
      nodeId: targetNode.id,
      command: verifyScript,
      headerLine: `$ ${fullCmd}\nStreaming deploy & container health verification on ${targetNode.id}…\n\n`,
      onFinish: (res) => {
        if (res.exit_code !== 0) {
          setLastVerifyStatus(res.exit_code === 16 ? 'Exited' : 'Failed');
          toast(
            willReplaceExisting
              ? `Deploy failed — previous '${cleanName}' container preserved`
              : 'Deploy command failed',
          );
        } else if (res.output.includes('INSPECT:true ')) {
          setLastVerifyStatus('Live');
          setExistingContainers((prev) => (prev.includes(cleanName) ? prev : [...prev, cleanName]));
          toast(`${cleanName} is running on ${targetNode.id}`);
        } else {
          setLastVerifyStatus('Exited');
          toast(`${cleanName} exited after start — check logs`);
        }
      },
    });
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <h1 className="text-lg font-bold tracking-tight">Deploy</h1>
        <div className="flex items-center gap-2 text-xs">
          {detectedRuntimes && !detectedRuntimes.podman && !detectedRuntimes.docker && (
            <button
              type="button"
              onClick={() => onSwitchTab(runtime)}
              className="text-[11px] font-semibold px-2.5 py-1 rounded bg-accent-soft hover:underline cursor-pointer"
            >
              Install {runtime === 'podman' ? 'Podman' : 'Docker'} →
            </button>
          )}
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(
              [
                ['podman', 'Podman'],
                ['docker', 'Docker'],
              ] as const
            ).map(([rt, lbl]) => (
              <button
                key={rt}
                type="button"
                onClick={() => setRuntime(rt)}
                className={`${runtime === rt ? 'btn-primary' : 'seg-off'} w-20 py-1 text-center text-xs cursor-pointer`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-3 sm:grid-cols-6 gap-1 p-1 rounded-xl border hairline surface text-xs w-full">
        {PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => pick(p.id)}
            className={`${stack === p.id ? 'btn-primary' : 'seg-off'} w-full py-2 text-center text-xs cursor-pointer`}
          >
            {p.name}
          </button>
        ))}
      </div>

      {/* Flush-aligned 2-column workspace: zero height shift across all preset & runtime tabs */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 lg:items-stretch">
        <div className="lg:col-span-6 panel-card p-5 space-y-4 text-xs">
          <div className="grid grid-cols-12 gap-3">
            <div className="col-span-6">
              <label className="text-[11px] font-medium ink-muted block mb-1">Name</label>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="col-span-3">
              <label className="text-[11px] font-medium ink-muted block mb-1">Port</label>
              <input
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="col-span-3">
              <label className="text-[11px] font-medium ink-muted block mb-1">Memory</label>
              <input
                value={mem}
                onChange={(e) => setMem(e.target.value)}
                className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>

          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">Image</label>
            <input
              value={image}
              onChange={(e) => setImage(e.target.value)}
              className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">
              Host Bind Mount (upload artifact via SFTP first, or leave blank)
            </label>
            <input
              value={mount}
              onChange={(e) => setMount(e.target.value)}
              placeholder="/srv/app:/app"
              className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">Command (optional)</label>
            <input
              value={cmd}
              onChange={(e) => setCmd(e.target.value)}
              placeholder="Default container entrypoint"
              className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>

          <button
            type="button"
            disabled={status === 'Running'}
            onClick={runDeploy}
            className={`${
              armedReplaceKey === replaceConfirmKey ? 'btn-danger' : 'btn-accent'
            } w-full py-2.5 text-center text-xs cursor-pointer disabled:opacity-75`}
          >
            {status === 'Running'
              ? `Deploying · ${deployTask?.elapsedSec ?? 0}s…`
              : armedReplaceKey === replaceConfirmKey
                ? `Confirm Replace '${cleanName}' on ${nodeId}`
                : willReplaceExisting
                  ? `Replace '${cleanName}' on ${nodeId || 'Node'}`
                  : `Deploy to ${nodeId || 'Node'}`}
          </button>
        </div>

        {/* Right column locked to exact height of left card on desktop (lg:inset-0) */}
        <div className="lg:col-span-6 lg:relative">
          <div className="flex flex-col gap-3 lg:absolute lg:inset-0 mono text-xs">
            <div
              className="shrink-0 border strong-border rounded-xl overflow-hidden"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <div className="h-9 px-4 border-b border-white/10 flex items-center justify-between text-[11px]">
                <span className="font-semibold" style={{ color: 'var(--term-muted)' }}>
                  Command Preview
                </span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      navigator.clipboard
                        ?.writeText(fullCmd)
                        .then(() => toast('Copied command'))
                        .catch(() => toast('Clipboard permission denied'))
                    }
                    className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                    style={{ color: 'var(--term-muted)' }}
                  >
                    <Copy size={11} />
                    <span>Copy</span>
                  </button>
                  <span className="font-semibold capitalize accent">{runtime}</span>
                </div>
              </div>
              <pre className="h-[92px] p-3.5 text-[11px] leading-5 overflow-y-auto whitespace-pre-wrap break-all">
                {fullCmd}
              </pre>
            </div>

            <div
              className="flex-1 min-h-0 flex flex-col border strong-border rounded-xl overflow-hidden"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <div className="h-9 px-4 border-b border-white/10 flex items-center justify-between text-[11px] shrink-0">
                <span className="font-semibold" style={{ color: 'var(--term-muted)' }}>
                  Deploy &amp; Health Log
                </span>
                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() =>
                      navigator.clipboard
                        ?.writeText(log)
                        .then(() => toast('Copied deploy log'))
                        .catch(() => toast('Clipboard permission denied'))
                    }
                    className="inline-flex items-center gap-1 hover:underline cursor-pointer"
                    style={{ color: 'var(--term-muted)' }}
                  >
                    <Copy size={11} />
                    <span>Copy</span>
                  </button>
                  <span
                    className={`font-semibold ${
                      status === 'Live'
                        ? 'text-ok'
                        : status === 'Failed' || status === 'Exited'
                          ? 'text-danger'
                          : 'accent'
                    }`}
                  >
                    {status}
                  </span>
                </div>
              </div>
              <pre className="h-52 lg:h-0 lg:flex-1 p-3.5 text-[11px] leading-5 overflow-y-auto whitespace-pre-wrap break-all">
                {log}
              </pre>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
