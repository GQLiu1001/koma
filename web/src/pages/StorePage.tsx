import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';

interface Recipe {
  id: string;
  name: string;
  tag: string;
  checkCmd: string;
  cmd: string;
}

const RECIPES: Recipe[] = [
  { id: 'podman', name: 'Podman', tag: 'RUNTIME', checkCmd: 'command -v podman', cmd: 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns' },
  { id: 'docker', name: 'Docker Engine', tag: 'RUNTIME', checkCmd: 'command -v docker', cmd: 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker' },
  { id: 'caddy', name: 'Caddy', tag: 'PROXY', checkCmd: 'command -v caddy', cmd: 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y caddy && systemctl enable --now caddy' },
  { id: 'nginx', name: 'Nginx', tag: 'PROXY', checkCmd: 'command -v nginx', cmd: 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx && systemctl enable --now nginx' },
  { id: 'mysql8', name: 'MySQL 8.0', tag: 'DB', checkCmd: 'podman ps -a --format "{{.Names}}" 2>/dev/null | grep -qx mysql8', cmd: 'podman run -d --restart=always --name mysql8 -p 127.0.0.1:3306:3306 -e MYSQL_ROOT_PASSWORD=changeme mysql:8.0' },
  { id: 'postgres17', name: 'PostgreSQL 17', tag: 'DB', checkCmd: 'podman ps -a --format "{{.Names}}" 2>/dev/null | grep -qx pg17', cmd: 'podman run -d --restart=always --name pg17 -p 127.0.0.1:5432:5432 -e POSTGRES_PASSWORD=changeme pgvector/pgvector:pg17' },
  { id: 'redis7', name: 'Redis 7', tag: 'CACHE', checkCmd: 'podman ps -a --format "{{.Names}}" 2>/dev/null | grep -qx redis7', cmd: 'podman run -d --restart=always --name redis7 -p 127.0.0.1:6379:6379 redis:7.4-alpine --appendonly yes' },
  { id: 'rabbitmq', name: 'RabbitMQ 4.0', tag: 'MQ', checkCmd: 'podman ps -a --format "{{.Names}}" 2>/dev/null | grep -qx rabbitmq', cmd: 'podman run -d --restart=always --name rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 rabbitmq:4.0-management-alpine' },
  { id: 'minio', name: 'MinIO', tag: 'STORAGE', checkCmd: 'podman ps -a --format "{{.Names}}" 2>/dev/null | grep -qx minio', cmd: 'podman run -d --restart=always --name minio -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 quay.io/minio/minio:RELEASE server /data --console-address :9001' },
  { id: 'fail2ban', name: 'Fail2Ban', tag: 'SEC', checkCmd: 'command -v fail2ban-client', cmd: 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban && systemctl enable --now fail2ban' },
];

interface StorePageProps {
  nodeId: string;
  toast: (msg: string) => void;
}

const storeCache = new Map<string, Record<string, boolean>>();

export function StorePage({ nodeId, toast }: StorePageProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'available' | 'installed'>('all');
  const [installedMap, setInstalledMap] = useState<Record<string, boolean>>(
    () => (nodeId ? storeCache.get(nodeId) ?? {} : {}),
  );
  const [execLog, setExecLog] = useState<{ title: string; output: string } | null>(null);

  const probeInstalled = async () => {
    if (!nodeId) {
      setInstalledMap({});
      return;
    }
    const script = RECIPES.map((r) => `(${r.checkCmd} >/dev/null 2>&1 && echo "OK:${r.id}") || true`).join('; ');
    try {
      const res = await api.exec(nodeId, script);
      const next: Record<string, boolean> = {};
      for (const line of res.stdout.split('\n')) {
        if (line.startsWith('OK:')) next[line.slice(3).trim()] = true;
      }
      storeCache.set(nodeId, next);
      setInstalledMap(next);
    } catch {
      if (!storeCache.has(nodeId)) setInstalledMap({});
    }
  };

  useEffect(() => {
    if (nodeId && storeCache.has(nodeId)) {
      setInstalledMap(storeCache.get(nodeId)!);
    }
    probeInstalled();
  }, [nodeId]);

  const runRecipe = async (r: Recipe) => {
    if (!nodeId) {
      toast('ERR // ADD AN SSH NODE FIRST');
      return;
    }
    setExecLog({ title: `EXEC // ${r.name}`, output: `$ ${r.cmd}\nRunning on ${nodeId}...` });
    try {
      const res = await api.exec(nodeId, r.cmd);
      setExecLog({
        title: `EXEC // ${r.name}`,
        output: `$ ${r.cmd}\n\n${res.stdout || ''}${res.stderr || ''}\n[exit ${res.exit_code}]`,
      });
      if (res.exit_code === 0) {
        toast(`INSTALLED // ${r.name.toUpperCase()}`);
        probeInstalled();
      }
    } catch (e) {
      setExecLog({ title: `EXEC // ${r.name}`, output: String(e) });
    }
  };

  const visible = RECIPES.filter((r) => {
    const inst = !!installedMap[r.id];
    if (filter === 'installed' && !inst) return false;
    if (filter === 'available' && inst) return false;
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return r.name.toLowerCase().includes(q) || r.tag.toLowerCase().includes(q);
  });

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">STORE</h1>
        <div className="flex flex-wrap items-center gap-2 mono text-xs">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="search..."
            className="w-44 sm:w-52 px-3 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(
              [
                ['all', 'ALL'],
                ['available', 'AVAILABLE'],
                ['installed', 'INSTALLED'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`${filter === k ? 'btn-primary' : 'seg-off'} w-20 py-1 text-center text-[10px] uppercase cursor-pointer`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {visible.length === 0 ? (
          <div className="col-span-full panel-card p-8 text-center mono text-xs ink-muted">NO MATCHING RECIPES</div>
        ) : (
          visible.map((r) => {
            const inst = !!installedMap[r.id];
            return (
              <div key={r.id} className="panel-card p-4 flex flex-col justify-between gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`${inst ? 'dot-live' : 'dot-off'} shrink-0`} />
                    <span className="font-extrabold text-sm truncate" title={r.name}>
                      {r.name}
                    </span>
                  </div>
                  <span className="mono text-[10px] font-bold px-2 py-0.5 rounded-md bg-accent-soft shrink-0">
                    {r.tag}
                  </span>
                </div>
                <div className="mono text-[11px] ink-muted truncate" title={r.cmd}>
                  $ {r.cmd}
                </div>
                <div className="flex items-center justify-between pt-1">
                  <span className="mono text-[10px] font-bold ink-muted">{inst ? 'INSTALLED' : 'READY'}</span>
                  <button
                    type="button"
                    onClick={() => runRecipe(r)}
                    className={`${inst ? 'btn-ghost' : 'btn-primary'} w-24 py-1 text-center text-[11px] mono uppercase cursor-pointer`}
                  >
                    {inst ? 'REINSTALL' : 'INSTALL'}
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <Modal open={!!execLog} title={execLog?.title || 'EXEC'} onClose={() => setExecLog(null)}>
        <pre
          className="flex-1 p-4 mono text-xs leading-6 whitespace-pre-wrap rounded-lg overflow-auto"
          style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
        >
          {execLog?.output}
        </pre>
      </Modal>
    </section>
  );
}
