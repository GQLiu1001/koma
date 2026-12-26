import { useEffect, useState } from 'react';
import { api } from '../api/client';

interface ServiceRow {
  unit: string;
  load: string;
  active: string;
  sub: string;
  desc: string;
}

interface ServicesPageProps {
  nodeId: string;
  onOpenLogs: (title: string, fetcher: (tail: number) => Promise<string>) => void;
  toast: (msg: string) => void;
}

const INFRA_RE = /^(mysql|mariadb|postgres|redis|rabbitmq|minio|nacos|mongod|caddy|nginx|docker|podman)/i;
const servicesCache = new Map<string, ServiceRow[]>();

export function ServicesPage({ nodeId, onOpenLogs, toast }: ServicesPageProps) {
  const cached = nodeId ? servicesCache.get(nodeId) : undefined;
  const [units, setUnits] = useState<ServiceRow[]>(cached ?? []);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [loading, setLoading] = useState(Boolean(nodeId && !cached));
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const loadUnits = async (silent = false) => {
    if (!nodeId) return;
    if (!silent) setLoading(true);
    try {
      const res = await api.exec(
        nodeId,
        'systemctl list-units --type=service --all --no-pager --no-legend | head -n 60',
      );
      const parsed: ServiceRow[] = res.stdout
        .split('\n')
        .map((l) => l.trim().replace(/^●\s*/, ''))
        .filter(Boolean)
        .map((line) => {
          const p = line.split(/\s+/);
          return {
            unit: p[0] || '',
            load: p[1] || '',
            active: p[2] || '',
            sub: p[3] || '',
            desc: p.slice(4).join(' '),
          };
        })
        .filter((u) => u.unit.endsWith('.service'));
      servicesCache.set(nodeId, parsed);
      setUnits(parsed);
    } catch {
      if (!servicesCache.has(nodeId)) setUnits([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!nodeId) {
      setUnits([]);
      setLoading(false);
      return;
    }
    const hit = servicesCache.get(nodeId);
    if (hit) {
      setUnits(hit);
      setLoading(false);
      loadUnits(true);
    } else {
      setUnits([]);
      setLoading(true);
      loadUnits(false);
    }
  }, [nodeId]);

  const act = async (unit: string, op: 'restart' | 'stop' | 'start') => {
    const key = `${unit}:${op}`;
    if (busyKey) return;
    setBusyKey(key);
    try {
      const res = await api.exec(nodeId, `systemctl ${op} ${unit}`);
      toast(res.exit_code === 0 ? `${op.toUpperCase()} // ${unit}` : `ERR // ${op.toUpperCase()} ${unit}`);
      await loadUnits(true);
    } finally {
      setBusyKey(null);
    }
  };

  const q = query.trim().toLowerCase();
  const filtered = units.filter((u) => {
    if (filter === 'active' && u.active !== 'active') return false;
    if (filter === 'inactive' && u.active === 'active') return false;
    if (!q) return true;
    return u.unit.toLowerCase().includes(q) || u.desc.toLowerCase().includes(q);
  });
  const infra = filtered.filter((u) => INFRA_RE.test(u.unit));
  const apps = filtered.filter((u) => !INFRA_RE.test(u.unit));

  const renderCard = (u: ServiceRow, isInfra: boolean) => {
    const running = u.active === 'active';
    return (
      <div
        key={u.unit}
        className="panel-card p-3.5 flex flex-col xl:flex-row xl:items-center justify-between gap-3"
      >
        <div className="space-y-1 min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className={`${running ? 'dot-live' : 'dot-off'} shrink-0`} />
            <span className="mono text-sm font-extrabold truncate" title={u.unit}>
              {u.unit}
            </span>
            <span
              className={`mono text-[10px] font-bold px-1.5 py-0.5 rounded-md shrink-0 ${
                isInfra ? 'bg-accent-soft' : 'border hairline ink-soft'
              }`}
            >
              {u.sub.toUpperCase()}
            </span>
          </div>
          <div className="mono text-[11px] ink-muted truncate pl-4" title={u.desc}>
            {u.desc || 'systemd unit'}
          </div>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 mono">
          <button
            type="button"
            onClick={() =>
              onOpenLogs(`JOURNALCTL // ${u.unit}`, async (tail) => {
                const r = await api.exec(nodeId, `journalctl -u ${u.unit} -n ${tail} --no-pager 2>&1`);
                return r.stdout || r.stderr;
              })
            }
            className="btn-primary w-16 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            LOGS
          </button>
          <button
            type="button"
            disabled={busyKey === `${u.unit}:restart`}
            onClick={() => act(u.unit, 'restart')}
            className="btn-ghost w-20 py-1.5 text-center text-[11px] uppercase cursor-pointer disabled:opacity-50"
          >
            {busyKey === `${u.unit}:restart` ? '...' : 'RESTART'}
          </button>
          <button
            type="button"
            disabled={busyKey === `${u.unit}:${running ? 'stop' : 'start'}`}
            onClick={() => act(u.unit, running ? 'stop' : 'start')}
            className={`${running ? 'btn-ghost' : 'btn-accent'} w-16 py-1.5 text-center text-[11px] uppercase cursor-pointer disabled:opacity-50`}
          >
            {busyKey === `${u.unit}:${running ? 'stop' : 'start'}` ? '...' : running ? 'STOP' : 'START'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">SERVICES</h1>
        <div className="flex flex-wrap items-center gap-2 mono text-xs">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="search unit..."
            className="w-40 sm:w-48 px-3 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(
              [
                ['all', 'ALL'],
                ['active', 'ACTIVE'],
                ['inactive', 'STOPPED'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`${filter === k ? 'btn-primary' : 'seg-off'} w-20 py-1 text-center text-[10px] cursor-pointer`}
              >
                {lbl}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => loadUnits(false)}
            className="btn-ghost px-3 py-1.5 text-[11px] uppercase cursor-pointer"
          >
            REFRESH
          </button>
        </div>
      </div>

      {!nodeId ? (
        <div className="panel-card p-8 text-center mono text-xs ink-muted">
          SELECT OR ADD AN SSH NODE TO INSPECT SYSTEMD SERVICES
        </div>
      ) : loading ? (
        <>
          <div className="space-y-3">
            <div className="mono text-xs font-extrabold tracking-[0.14em] uppercase accent">INFRA</div>
            <div className="space-y-2.5">
              {[0, 1].map((i) => (
                <div
                  key={i}
                  className="panel-card p-3.5 flex flex-col xl:flex-row xl:items-center justify-between gap-3"
                >
                  <div className="space-y-2 min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="skel h-2 w-2 rounded-full shrink-0" />
                      <span className="skel h-4" style={{ width: `${140 + i * 48}px` }} />
                      <span className="skel h-4 w-14" />
                    </div>
                    <div className="pl-4">
                      <span className="skel h-3" style={{ width: `${220 + i * 64}px` }} />
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="skel h-7 w-16" />
                    <span className="skel h-7 w-20" />
                    <span className="skel h-7 w-16" />
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            <div className="mono text-xs font-extrabold tracking-[0.14em] uppercase ink-muted">SYSTEM / APPS</div>
            <div className="space-y-2.5">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div
                  key={i}
                  className="panel-card p-3.5 flex flex-col xl:flex-row xl:items-center justify-between gap-3"
                >
                  <div className="space-y-2 min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="skel h-2 w-2 rounded-full shrink-0" />
                      <span className="skel h-4" style={{ width: `${150 + ((i * 37) % 110)}px` }} />
                      <span className="skel h-4 w-14" />
                    </div>
                    <div className="pl-4">
                      <span className="skel h-3" style={{ width: `${200 + ((i * 53) % 160)}px` }} />
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <span className="skel h-7 w-16" />
                    <span className="skel h-7 w-20" />
                    <span className="skel h-7 w-16" />
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      ) : (
        <>
          {infra.length > 0 ? (
            <div className="space-y-3">
              <div className="mono text-xs font-extrabold tracking-[0.14em] uppercase accent">
                INFRA ({infra.length})
              </div>
              <div className="space-y-2.5">{infra.map((u) => renderCard(u, true))}</div>
            </div>
          ) : (
            <div className="panel-card px-4 py-2.5 flex items-center justify-between mono text-[11px] ink-muted">
              <span>
                <span className="accent font-extrabold mr-2">INFRA (0)</span>
                NO INFRA SERVICES DETECTED ON NODE
              </span>
            </div>
          )}

          <div className="space-y-3">
            <div className="mono text-xs font-extrabold tracking-[0.14em] uppercase ink-muted">
              SYSTEM / APPS ({apps.length})
            </div>
            <div className="space-y-2.5">
              {apps.length ? (
                apps.map((u) => renderCard(u, false))
              ) : (
                <div className="panel-card p-5 mono text-xs ink-muted">NO MATCHING UNITS</div>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
