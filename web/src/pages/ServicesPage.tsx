import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { nodeSignature, type NodeItem } from '../types/koma';

interface ServiceRow {
  unit: string;
  load: string;
  active: string;
  sub: string;
  desc: string;
}

interface ServicesPageProps {
  node: NodeItem | null;
  onOpenLogs: (title: string, fetcher: (tail: number) => Promise<string>) => void;
  toast: (msg: string) => void;
}

const INFRA_RE = /^(mysql|mariadb|postgres|redis|rabbitmq|minio|nacos|mongod|caddy|nginx|docker|podman)/i;
const MAX_UNITS = 300;
const servicesCache = new Map<string, { units: ServiceRow[]; truncated: boolean }>();

export function ServicesPage({ node, onOpenLogs, toast }: ServicesPageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cached = sig ? servicesCache.get(sig) : undefined;

  const [units, setUnits] = useState<ServiceRow[]>(cached?.units ?? []);
  const [truncated, setTruncated] = useState(cached?.truncated ?? false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [loading, setLoading] = useState(Boolean(nodeId && !cached));
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;

  const loadUnits = async (silent = false) => {
    if (!node) return;
    const reqSig = sig;
    const reqNodeId = node.id;
    if (!silent) setLoading(true);
    try {
      const res = await api.exec(
        reqNodeId,
        `systemctl list-units --type=service --all --no-pager --no-legend | head -n ${MAX_UNITS + 1}`,
      );
      if (activeSigRef.current !== reqSig) return;
      if (res.exit_code !== 0 && !res.stdout.trim()) {
        if (!silent) toast(`ERR // ${res.stderr.trim() || 'SYSTEMCTL FAILED'}`);
        return;
      }
      const rawLines = res.stdout
        .split('\n')
        .map((l) => l.trim().replace(/^●\s*/, ''))
        .filter(Boolean);
      const isTrunc = rawLines.length > MAX_UNITS;
      const parsed: ServiceRow[] = rawLines
        .slice(0, MAX_UNITS)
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
      servicesCache.set(reqSig, { units: parsed, truncated: isTrunc });
      setUnits(parsed);
      setTruncated(isTrunc);
    } catch (e) {
      if (activeSigRef.current !== reqSig) return;
      if (!silent) toast(`ERR // ${String(e)}`);
      if (!servicesCache.has(reqSig)) setUnits([]);
    } finally {
      if (activeSigRef.current === reqSig) setLoading(false);
    }
  };

  useEffect(() => {
    if (!node) {
      setUnits([]);
      setTruncated(false);
      setLoading(false);
      return;
    }
    const hit = servicesCache.get(sig);
    if (hit) {
      setUnits(hit.units);
      setTruncated(hit.truncated);
      setLoading(false);
      loadUnits(true);
    } else {
      setUnits([]);
      setTruncated(false);
      setLoading(true);
      loadUnits(false);
    }
  }, [sig]);

  const act = async (unit: string, op: 'restart' | 'stop' | 'start') => {
    if (!node || busyKey) return;
    const clean = unit.replace(/[^a-zA-Z0-9._@-]/g, '');
    const key = `${sig}:${unit}:${op}`;
    setBusyKey(key);
    try {
      const res = await api.exec(node.id, `systemctl ${op} '${clean}'`);
      toast(
        res.exit_code === 0
          ? `${op.toUpperCase()} // ${unit}`
          : `ERR // ${res.stderr.trim() || `${op.toUpperCase()} ${unit}`}`,
      );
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
    const clean = u.unit.replace(/[^a-zA-Z0-9._@-]/g, '');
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
              onOpenLogs(`JOURNALCTL // ${nodeId}:${u.unit}`, async (tail) => {
                const r = await api.exec(nodeId, `journalctl -u '${clean}' -n ${tail} --no-pager`);
                if (r.exit_code !== 0 && !r.stdout.trim()) {
                  throw new Error(r.stderr.trim() || 'journalctl failed');
                }
                return r.stdout || r.stderr;
              })
            }
            className="btn-primary w-16 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            LOGS
          </button>
          <button
            type="button"
            disabled={busyKey === `${sig}:${u.unit}:restart`}
            onClick={() => act(u.unit, 'restart')}
            className="btn-ghost w-20 py-1.5 text-center text-[11px] uppercase cursor-pointer disabled:opacity-50"
          >
            {busyKey === `${sig}:${u.unit}:restart` ? '...' : 'RESTART'}
          </button>
          <button
            type="button"
            disabled={busyKey === `${sig}:${u.unit}:${running ? 'stop' : 'start'}`}
            onClick={() => act(u.unit, running ? 'stop' : 'start')}
            className={`${running ? 'btn-ghost' : 'btn-accent'} w-16 py-1.5 text-center text-[11px] uppercase cursor-pointer disabled:opacity-50`}
          >
            {busyKey === `${sig}:${u.unit}:${running ? 'stop' : 'start'}` ? '...' : running ? 'STOP' : 'START'}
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

      {truncated && (
        <div className="panel-card px-4 py-2 mono text-[11px] accent font-bold">
          SHOWING FIRST {MAX_UNITS} SYSTEMD UNITS — USE FILTER OR SHELL FOR ADDITIONAL UNITS
        </div>
      )}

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
