import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { clearTask, startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { clearRuntimeCache } from './RuntimePage';
import { nodeSignature, nodeTargetFingerprint, type NodeItem } from '../types/koma';

interface Recipe {
  id: string;
  name: string;
  tag: string;
  needsContainerRuntime?: boolean;
  needsSecretLabel?: string;
  defaultUser?: string;
  containerName?: string;
  checkCmd: (rt: string) => string;
  buildCmd: (rt: string, secret: string, isReinstall: boolean) => string;
}

function generateStrongSecret(len = 18): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => alphabet[b % alphabet.length]).join('');
}

const STORE_PASSWORD_RE = /^[A-Za-z0-9@#%^&*()_+\-=.,:?/~!]{6,64}$/;

function sanitizePassword(s: string): string {
  return s.replace(/'/g, `'\\''`);
}

const PODMAN_MIRROR_SETUP = `mkdir -p /etc/containers/registries.conf.d && [ -f /etc/containers/registries.conf.d/koma-mirrors.conf ] || cat > /etc/containers/registries.conf.d/koma-mirrors.conf << 'EOF'
unqualified-search-registries = ["docker.io"]

[[registry]]
prefix = "docker.io"
location = "docker.io"
[[registry.mirror]]
location = "docker.m.daocloud.io"
[[registry.mirror]]
location = "docker.1ms.run"
EOF`;

function wrapContainerCmd(rt: string, inner: string): string {
  const mirrorPrep = rt === 'podman' ? `${PODMAN_MIRROR_SETUP}\n` : '';
  return `${mirrorPrep}(${rt} network inspect koma-net >/dev/null 2>&1 || ${rt} network create koma-net >/dev/null 2>&1 || true) && ${inner}`;
}

function buildStoreContainerCmd(
  rt: string,
  cName: string,
  dataDir: string,
  runBodyAfterName: string,
  reinst: boolean,
): string {
  const runCmd = `${rt} run -d --restart=always --label koma.store=1 --network koma-net --name ${cName} ${runBodyAfterName}`;
  const cleanCred = `rm -f /var/lib/koma/creds/*-${cName}.pass 2>/dev/null || true`;
  if (!reinst) {
    return wrapContainerCmd(rt, `mkdir -p ${dataDir} && ${runCmd} && ${cleanCred}`);
  }
  const safeSwap = [
    `mkdir -p ${dataDir}`,
    `BAK="${cName}-koma-bak-$$"`,
    `HAD_PREV=0`,
    `PREV_UP=0`,
    `if ${rt} container inspect ${cName} >/dev/null 2>&1; then`,
    `  HAD_PREV=1`,
    `  if [ "$(${rt} inspect -f '{{.State.Running}}' ${cName} 2>/dev/null)" = "true" ]; then PREV_UP=1; fi`,
    `  ${rt} stop ${cName} >/dev/null 2>&1 || true`,
    `  ${rt} rename ${cName} "$BAK"`,
    `fi`,
    `if ${runCmd}; then`,
    `  if [ "$HAD_PREV" -eq 1 ]; then ${rt} rm -f "$BAK" >/dev/null 2>&1 || true; fi`,
    `  ${cleanCred}`,
    `else`,
    `  ${rt} rm -f ${cName} >/dev/null 2>&1 || true`,
    `  if [ "$HAD_PREV" -eq 1 ]; then`,
    `    ${rt} rename "$BAK" ${cName} >/dev/null 2>&1 || true`,
    `    if [ "$PREV_UP" -eq 1 ]; then ${rt} start ${cName} >/dev/null 2>&1 || true; fi`,
    `  fi`,
    `  exit 19`,
    `fi`,
  ].join('\n');
  return wrapContainerCmd(rt, `(\n${safeSwap}\n)`);
}

const RECIPES: Recipe[] = [
  {
    id: 'podman',
    name: 'Podman',
    tag: 'Runtime',
    checkCmd: () => 'command -v podman',
    buildCmd: () =>
      `DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns && (systemctl enable --now podman-restart.service >/dev/null 2>&1 || true) && ${PODMAN_MIRROR_SETUP}`,
  },
  {
    id: 'docker',
    name: 'Docker Engine',
    tag: 'Runtime',
    checkCmd: () => 'command -v docker',
    buildCmd: () => 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker',
  },
  {
    id: 'caddy',
    name: 'Caddy',
    tag: 'Proxy',
    checkCmd: () => 'command -v caddy',
    buildCmd: () =>
      'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y caddy && systemctl enable --now caddy',
  },
  {
    id: 'nginx',
    name: 'Nginx',
    tag: 'Proxy',
    checkCmd: () => 'command -v nginx',
    buildCmd: () =>
      'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx && systemctl enable --now nginx',
  },
  {
    id: 'mysql8',
    name: 'MySQL 8.0',
    tag: 'Database',
    needsContainerRuntime: true,
    needsSecretLabel: 'Root Password (user: root)',
    defaultUser: 'root',
    containerName: 'mysql8',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx mysql8`,
    buildCmd: (rt, pw, reinst) =>
      buildStoreContainerCmd(
        rt,
        'mysql8',
        '/srv/data/mysql8',
        `-v /srv/data/mysql8:/var/lib/mysql -p 127.0.0.1:3306:3306 -e 'MYSQL_ROOT_PASSWORD=${sanitizePassword(pw)}' mysql:8.0`,
        reinst,
      ),
  },
  {
    id: 'postgres17',
    name: 'PostgreSQL 17',
    tag: 'Database',
    needsContainerRuntime: true,
    needsSecretLabel: 'Superuser Password (user: postgres)',
    defaultUser: 'postgres',
    containerName: 'pg17',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx pg17`,
    buildCmd: (rt, pw, reinst) =>
      buildStoreContainerCmd(
        rt,
        'pg17',
        '/srv/data/pg17',
        `-v /srv/data/pg17:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 -e 'POSTGRES_PASSWORD=${sanitizePassword(pw)}' pgvector/pgvector:pg17`,
        reinst,
      ),
  },
  {
    id: 'redis7',
    name: 'Redis 7',
    tag: 'Cache',
    needsContainerRuntime: true,
    needsSecretLabel: 'Redis Password (user: default)',
    defaultUser: 'default',
    containerName: 'redis7',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx redis7`,
    buildCmd: (rt, pw, reinst) =>
      buildStoreContainerCmd(
        rt,
        'redis7',
        '/srv/data/redis7',
        `-v /srv/data/redis7:/data -p 127.0.0.1:6379:6379 redis:7.4-alpine --appendonly yes --requirepass '${sanitizePassword(pw)}'`,
        reinst,
      ),
  },
  {
    id: 'rabbitmq',
    name: 'RabbitMQ 4.0',
    tag: 'Queue',
    needsContainerRuntime: true,
    needsSecretLabel: 'Admin Password (user: admin)',
    defaultUser: 'admin',
    containerName: 'rabbitmq',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx rabbitmq`,
    buildCmd: (rt, pw, reinst) =>
      buildStoreContainerCmd(
        rt,
        'rabbitmq',
        '/srv/data/rabbitmq',
        `-v /srv/data/rabbitmq:/var/lib/rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 -e RABBITMQ_DEFAULT_USER=admin -e 'RABBITMQ_DEFAULT_PASS=${sanitizePassword(pw)}' rabbitmq:4.0-management-alpine`,
        reinst,
      ),
  },
  {
    id: 'minio',
    name: 'MinIO',
    tag: 'Storage',
    needsContainerRuntime: true,
    needsSecretLabel: 'Root Password (user: admin)',
    defaultUser: 'admin',
    containerName: 'minio',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx minio`,
    buildCmd: (rt, pw, reinst) =>
      buildStoreContainerCmd(
        rt,
        'minio',
        '/srv/data/minio',
        `-v /srv/data/minio:/data -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 -e MINIO_ROOT_USER=admin -e 'MINIO_ROOT_PASSWORD=${sanitizePassword(pw)}' swr.cn-north-4.myhuaweicloud.com/ddn-k8s/docker.io/minio/minio:RELEASE.2025-04-22T22-12-26Z server /data --console-address :9001`,
        reinst,
      ),
  },
  {
    id: 'fail2ban',
    name: 'Fail2Ban',
    tag: 'Security',
    checkCmd: () => 'command -v fail2ban-client',
    buildCmd: () =>
      'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban && systemctl enable --now fail2ban',
  },
];

interface StorePageProps {
  node: NodeItem | null;
  toast: (msg: string) => void;
}

type StoreCacheVal = {
  map: Record<string, boolean>;
  unmanagedMap: Record<string, boolean>;
  rt: 'podman' | 'docker' | null;
};
const storeCache = new Map<string, StoreCacheVal>();

export function clearStoreCache() {
  storeCache.clear();
}

export function StorePage({ node, toast }: StorePageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cached = sig ? storeCache.get(sig) : undefined;

  const [boundSig, setBoundSig] = useState(sig);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'available' | 'installed'>('all');
  const [probing, setProbing] = useState<boolean>(Boolean(nodeId && !cached));
  const [installedMap, setInstalledMap] = useState<Record<string, boolean>>(cached?.map ?? {});
  const [unmanagedMap, setUnmanagedMap] = useState<Record<string, boolean>>(cached?.unmanagedMap ?? {});
  const [activeRt, setActiveRt] = useState<'podman' | 'docker' | null>(cached?.rt ?? null);
  const [pendingSecret, setPendingSecret] = useState<{
    recipe: Recipe;
    secret: string;
    reinstall: boolean;
    unmanagedExisting: boolean;
    confirmedUnmanaged: boolean;
    nodeId: string;
    nodeSig: string;
    nodeTarget: string;
    nodeHostLabel: string;
    rt: 'podman' | 'docker';
  } | null>(null);

  if (boundSig !== sig) {
    setBoundSig(sig);
    setProbing(Boolean(nodeId && !cached));
    setInstalledMap(cached?.map ?? {});
    setUnmanagedMap(cached?.unmanagedMap ?? {});
    setActiveRt(cached?.rt ?? null);
    setPendingSecret(null);
  }

  const storeTaskKey = `store:${sig}`;
  const storeTask = useTask(storeTaskKey);
  const [modalClosedManually, setModalClosedManually] = useState(false);

  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;

  const copyText = (val: string, label: string) => {
    navigator.clipboard
      ?.writeText(val)
      .then(() => toast(`Copied ${label}`))
      .catch(() => toast('Clipboard permission denied'));
  };

  const probeInstalled = async () => {
    if (!node) {
      setProbing(false);
      setInstalledMap({});
      setUnmanagedMap({});
      setActiveRt(null);
      return;
    }
    const reqSig = sig;
    if (!storeCache.has(reqSig)) setProbing(true);
    const rtDetect =
      'RT=$(command -v podman >/dev/null 2>&1 && echo podman || (command -v docker >/dev/null 2>&1 && echo docker || echo none)); echo "RT:$RT"';
    const checks = RECIPES.map((r) => {
      const c = r.needsContainerRuntime ? r.checkCmd('$RT') : r.checkCmd('podman');
      if (r.containerName) {
        return `if ${c} >/dev/null 2>&1; then echo "OK:${r.id}"; LBL=$($RT inspect -f '{{index .Config.Labels "koma.store"}}' ${r.containerName} 2>/dev/null || true); if [ "$LBL" != "1" ]; then echo "EXT:${r.id}"; fi; fi`;
      }
      return `(${c} >/dev/null 2>&1 && echo "OK:${r.id}") || true`;
    }).join('; ');

    try {
      const res = await api.exec(node.id, `${rtDetect}; ${checks}`);
      if (activeSigRef.current !== reqSig) return;
      const next: Record<string, boolean> = {};
      const nextUnmanaged: Record<string, boolean> = {};
      let detectedRt: 'podman' | 'docker' | null = null;
      for (const line of res.stdout.split('\n')) {
        const t = line.trim();
        if (t === 'RT:podman') detectedRt = 'podman';
        else if (t === 'RT:docker') detectedRt = 'docker';
        else if (t.startsWith('OK:')) next[t.slice(3).trim()] = true;
        else if (t.startsWith('EXT:')) nextUnmanaged[t.slice(4).trim()] = true;
      }
      storeCache.set(reqSig, { map: next, unmanagedMap: nextUnmanaged, rt: detectedRt });
      setInstalledMap(next);
      setUnmanagedMap(nextUnmanaged);
      setActiveRt(detectedRt);
    } catch {
      if (!storeCache.has(reqSig)) {
        setInstalledMap({});
        setUnmanagedMap({});
      }
    } finally {
      if (activeSigRef.current === reqSig) {
        setProbing(false);
      }
    }
  };

  useEffect(() => {
    if (sig && storeCache.has(sig)) {
      const c = storeCache.get(sig)!;
      setInstalledMap(c.map);
      setUnmanagedMap(c.unmanagedMap);
      setActiveRt(c.rt);
      setProbing(false);
    }
    probeInstalled();
  }, [sig]);

  // Whenever an active store install task finishes with exitCode 0, refresh installed state immediately
  useEffect(() => {
    if (storeTask && !storeTask.running && storeTask.exitCode === 0) {
      if (sig && storeCache.has(sig)) {
        const c = storeCache.get(sig)!;
        setInstalledMap(c.map);
        setUnmanagedMap(c.unmanagedMap);
        setActiveRt(c.rt);
      }
      probeInstalled();
    }
  }, [storeTask?.running, storeTask?.exitCode]);

  const executeRecipe = async (
    r: Recipe,
    secret: string,
    isReinstall: boolean,
    boundTarget?: { nodeId: string; nodeSig: string; nodeTarget?: string; rt: 'podman' | 'docker' },
  ) => {
    if (!node) return;
    if (boundTarget && (node.id !== boundTarget.nodeId || sig !== boundTarget.nodeSig)) {
      toast('Target host changed while modal was open — operation cancelled');
      setPendingSecret(null);
      return;
    }
    if (r.needsSecretLabel && !STORE_PASSWORD_RE.test(secret)) {
      toast('Password must be 6–64 chars without quotes, spaces, or shell variables ($ / `)');
      return;
    }
    const targetNodeId = boundTarget?.nodeId || node.id;
    const reqSig = boundTarget?.nodeSig || sig;
    const expectedTarget = boundTarget?.nodeTarget || nodeTargetFingerprint(node);
    const rt = boundTarget?.rt || activeRt || 'podman';
    const previewCmd = r.buildCmd(rt, '••••••••', isReinstall);
    setPendingSecret(null);
    setModalClosedManually(false);

    // P0-05 & P1-14: Execute via Rust ops store installer (checks rename failure before setting backup state, verifies readiness, and propagates true exit codes!)
    await startStreamingTask({
      key: `store:${reqSig}`,
      tab: 'store',
      label: `${r.name} · ${targetNodeId}`,
      nodeId: targetNodeId,
      expectedTarget,
      endpointUrl: `/api/nodes/${encodeURIComponent(targetNodeId)}/ops/store/stream`,
      payload: {
        recipe_id: r.id,
        runtime: rt,
        secret,
        reinstall: isReinstall,
      },
      headerLine: `$ ${previewCmd}\nStreaming live install on ${targetNodeId}…\n\n`,
      onFinish: (res) => {
        if (res.exit_code === 0) {
          const prevCache = storeCache.get(reqSig) || { map: {}, unmanagedMap: {}, rt };
          const nextRt =
            r.id === 'podman' ? 'podman' : r.id === 'docker' ? 'docker' : prevCache.rt;
          const nextMap = { ...prevCache.map, [r.id]: true };
          const nextUnmanaged = { ...prevCache.unmanagedMap };
          delete nextUnmanaged[r.id];
          storeCache.set(reqSig, { map: nextMap, unmanagedMap: nextUnmanaged, rt: nextRt });
          if (activeSigRef.current === reqSig) {
            setInstalledMap(nextMap);
            setUnmanagedMap(nextUnmanaged);
            setActiveRt(nextRt);
            probeInstalled();
          }
          clearRuntimeCache();
          toast(`Installed ${r.name} on ${targetNodeId}`);
        } else {
          toast(`${r.name} install failed`);
        }
      },
    });
  };

  const handleClickRecipe = (r: Recipe) => {
    if (!node) {
      toast('Connect an SSH host first');
      return;
    }
    if (r.needsContainerRuntime && !activeRt) {
      toast('Install Podman or Docker Engine first');
      return;
    }
    const isReinstall = !!installedMap[r.id];
    const unmanagedExisting = Boolean(isReinstall && r.containerName && unmanagedMap[r.id]);
    const rt = activeRt || 'podman';
    if (r.needsSecretLabel) {
      setPendingSecret({
        recipe: r,
        secret: generateStrongSecret(18),
        reinstall: isReinstall,
        unmanagedExisting,
        confirmedUnmanaged: !unmanagedExisting,
        nodeId: node.id,
        nodeSig: sig,
        nodeTarget: nodeTargetFingerprint(node),
        nodeHostLabel: `${node.user}@${node.host}:${node.port}`,
        rt,
      });
      return;
    }
    executeRecipe(r, '', isReinstall, {
      nodeId: node.id,
      nodeSig: sig,
      nodeTarget: nodeTargetFingerprint(node),
      rt,
    });
  };

  const showColdSkeleton = Boolean(nodeId && probing && !storeCache.has(sig));

  const visible = RECIPES.filter((r) => {
    if (!showColdSkeleton) {
      const inst = !!installedMap[r.id];
      if (filter === 'installed' && !inst) return false;
      if (filter === 'available' && inst) return false;
    }
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return r.name.toLowerCase().includes(q) || r.tag.toLowerCase().includes(q);
  });

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <h1 className="text-lg font-bold tracking-tight">Store</h1>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter packages…"
            className="w-44 sm:w-52 px-3 py-1.5 rounded-lg surface border hairline focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(
              [
                ['all', 'All'],
                ['available', 'Available'],
                ['installed', 'Installed'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`${filter === k ? 'btn-primary' : 'seg-off'} px-3 py-1 text-center text-xs cursor-pointer`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {visible.length === 0 ? (
          <div className="col-span-full panel-card p-8 text-center text-xs ink-muted">No matching packages</div>
        ) : (
          visible.map((r) => {
            const inst = !!installedMap[r.id];
            const missingRt = Boolean(r.needsContainerRuntime && nodeId && !activeRt);
            const previewCmd = r.buildCmd(activeRt || 'podman', '<SECRET>', false);
            return (
              <div key={r.id} className="panel-card p-4 flex flex-col justify-between gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    {showColdSkeleton ? (
                      <span className="skel h-2.5 w-2.5 rounded-full shrink-0" />
                    ) : (
                      <span className={`${inst ? 'dot-healthy' : 'dot-off'} shrink-0`} />
                    )}
                    <span className="font-bold text-sm truncate" title={r.name}>
                      {r.name}
                    </span>
                  </div>
                  <span className="mono text-[11px] font-medium px-2 py-0.5 rounded-md surface-alt border hairline ink-soft shrink-0">
                    {r.tag}
                  </span>
                </div>

                <div className="mono text-[11px] ink-muted truncate" title={previewCmd}>
                  $ {previewCmd}
                </div>

                <div className="flex items-center justify-between pt-1 gap-2 min-h-[28px]">
                  {showColdSkeleton ? (
                    <>
                      <span className="skel h-3.5 w-20 rounded" />
                      <span className="skel h-7 w-20 rounded-lg" />
                    </>
                  ) : (
                    <>
                      <span className="text-[11px] ink-muted">
                        {inst
                          ? 'Installed'
                          : missingRt
                            ? 'Requires Podman / Docker'
                            : activeRt && r.needsContainerRuntime
                              ? `via ${activeRt === 'podman' ? 'Podman' : 'Docker'}`
                              : 'Ready'}
                      </span>
                      <button
                        type="button"
                        disabled={missingRt}
                        onClick={() => handleClickRecipe(r)}
                        className={`${inst ? 'btn-ghost' : 'btn-primary'} px-3 py-1 text-center text-xs cursor-pointer disabled:opacity-40`}
                      >
                        {inst ? 'Recreate' : 'Install'}
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      <Modal
        open={!!pendingSecret}
        title={pendingSecret ? `${pendingSecret.recipe.name} · Credentials` : 'Credentials'}
        compact
        onClose={() => setPendingSecret(null)}
      >
        {pendingSecret && (() => {
          const trimmedPw = pendingSecret.secret.trim();
          const pwValid = STORE_PASSWORD_RE.test(trimmedPw);
          return (
            <div className="space-y-4 text-xs">
              <div className="p-2.5 rounded-lg surface-alt border hairline mono text-[11px] space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="ink-muted">Target Host</span>
                  <span className="font-bold">
                    {pendingSecret.nodeId} ({pendingSecret.nodeHostLabel})
                  </span>
                </div>
                {pendingSecret.recipe.containerName && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="ink-muted">Data Volume</span>
                    <span>/srv/data/{pendingSecret.recipe.containerName}</span>
                  </div>
                )}
                {pendingSecret.recipe.defaultUser && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="ink-muted">Default Username</span>
                    <span className="font-semibold">{pendingSecret.recipe.defaultUser}</span>
                  </div>
                )}
              </div>

              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">
                  {pendingSecret.recipe.needsSecretLabel}
                </label>
                <div className="flex gap-2">
                  <input
                    value={pendingSecret.secret}
                    onChange={(e) => setPendingSecret({ ...pendingSecret, secret: e.target.value })}
                    className="flex-1 px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={!pwValid}
                    onClick={() => copyText(trimmedPw, 'Password')}
                    className="btn-ghost px-3 py-2 cursor-pointer disabled:opacity-40"
                  >
                    Copy
                  </button>
                </div>
                {!pwValid && trimmedPw.length > 0 ? (
                  <div className="text-[11px] text-danger mt-1.5">
                    Use 6–64 characters (letters, digits, or @#%^&amp;*()_+-=.,:?/~! — no spaces, quotes, or $).
                  </div>
                ) : (
                  <div className="text-[11px] ink-muted mt-1.5">
                    View or manage credentials &amp; accounts anytime in <b>Podman / Docker → Access</b>.
                  </div>
                )}
              </div>
              {pendingSecret.reinstall && (
                <div className="p-2.5 rounded-lg bg-accent-soft border border-[var(--accent)] text-[11px] space-y-2">
                  <div className="font-medium">
                    Recreating on <b className="mono">{pendingSecret.nodeId}</b> will replace container{' '}
                    <b className="mono">{pendingSecret.recipe.containerName}</b> while keeping{' '}
                    <span className="mono">/srv/data/{pendingSecret.recipe.containerName}</span>.
                  </div>
                  {pendingSecret.unmanagedExisting && (
                    <label className="flex items-start gap-2 pt-1 border-t hairline cursor-pointer font-semibold">
                      <input
                        type="checkbox"
                        checked={pendingSecret.confirmedUnmanaged}
                        onChange={(e) =>
                          setPendingSecret({ ...pendingSecret, confirmedUnmanaged: e.target.checked })
                        }
                        className="mt-0.5"
                      />
                      <span>
                        Existing <code className="mono">{pendingSecret.recipe.containerName}</code> container was
                        created outside KOMA Store — replace custom flags/mounts with Store defaults
                      </span>
                    </label>
                  )}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-3 border-t hairline">
                <button
                  type="button"
                  onClick={() => setPendingSecret(null)}
                  className="btn-ghost px-3 py-1.5 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!pwValid || !pendingSecret.confirmedUnmanaged}
                  onClick={() =>
                    executeRecipe(pendingSecret.recipe, trimmedPw, pendingSecret.reinstall, {
                      nodeId: pendingSecret.nodeId,
                      nodeSig: pendingSecret.nodeSig,
                      nodeTarget: pendingSecret.nodeTarget,
                      rt: pendingSecret.rt,
                    })
                  }
                  className="btn-accent px-4 py-1.5 cursor-pointer disabled:opacity-40"
                >
                  {pendingSecret.reinstall ? `Recreate on ${pendingSecret.nodeId}` : `Install on ${pendingSecret.nodeId}`}
                </button>
              </div>
            </div>
          );
        })()}
      </Modal>

      {storeTask && modalClosedManually && (
        <div className="panel-card px-4 py-2.5 flex items-center justify-between text-xs">
          <span className="inline-flex items-center gap-2 font-medium">
            <span
              className={
                storeTask.running
                  ? 'dot-focus'
                  : storeTask.exitCode === 0
                    ? 'dot-healthy'
                    : 'dot-danger'
              }
            />
            {storeTask.label} —{' '}
            {storeTask.running ? `Installing · ${storeTask.elapsedSec}s` : `Finished (exit ${storeTask.exitCode})`}
          </span>
          <button
            type="button"
            onClick={() => setModalClosedManually(false)}
            className="btn-ghost px-2.5 py-1 text-xs cursor-pointer"
          >
            View Log
          </button>
        </div>
      )}

      <Modal
        open={Boolean(storeTask && !modalClosedManually)}
        title={
          storeTask ? `${storeTask.label}${storeTask.running ? ` · ${storeTask.elapsedSec}s` : ''}` : 'Install Log'
        }
        onClose={() => {
          if (storeTask?.running) {
            setModalClosedManually(true);
          } else {
            clearTask(storeTaskKey);
          }
        }}
      >
        <pre
          className="flex-1 p-4 mono text-xs leading-6 whitespace-pre-wrap rounded-lg overflow-auto"
          style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
        >
          {storeTask?.log}
        </pre>
      </Modal>
    </section>
  );
}
