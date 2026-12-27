import { useEffect, useRef, useState } from 'react';
import { ChevronRight, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import { TermSkeleton } from '../components/TermSkeleton';
import { nodeSignature, nodeTargetFingerprint, type NodeItem } from '../types/koma';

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

const INFRA_RE = /^(mysql|mariadb|postgres|redis|rabbitmq|minio|nacos|mongod|caddy|nginx|docker|podman|sing-box)/i;
const MAX_RENDER_UNITS = 300;
const servicesCache = new Map<string, { units: ServiceRow[] }>();
const serviceDetailCache = new Map<string, string>();

// P1-05: Quote exact systemd unit name (preserving valid instance characters like `:` in `worker@blue:8000.service`)
function quoteSystemdUnit(unit: string): string | null {
  if (!unit || !unit.endsWith('.service') || /[\s\0]/.test(unit)) return null;
  return `'${unit.replace(/'/g, `'\\''`)}'`;
}

export function ServicesPage({ node, onOpenLogs, toast }: ServicesPageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cached = sig ? servicesCache.get(sig) : undefined;

  const [boundSig, setBoundSig] = useState(sig);
  const [units, setUnits] = useState<ServiceRow[]>(cached?.units ?? []);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [loading, setLoading] = useState(Boolean(nodeId && !cached));
  const [busyOps, setBusyOps] = useState<Record<string, string>>({});
  const [expandedUnit, setExpandedUnit] = useState<string | null>(null);
  const [unitDetail, setUnitDetail] = useState<Record<string, string>>({});

  if (boundSig !== sig) {
    setBoundSig(sig);
    setUnits(cached?.units ?? []);
    setLoading(Boolean(nodeId && !cached));
    setExpandedUnit(null);
  }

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
        'systemctl list-units --type=service --all --no-pager --no-legend',
      );
      if (activeSigRef.current !== reqSig) return;
      if (res.exit_code !== 0 && !res.stdout.trim()) {
        if (!silent) toast(`Failed: ${res.stderr.trim() || 'systemctl error'}`);
        return;
      }
      const rawLines = res.stdout
        .split('\n')
        .map((l) => l.trim().replace(/^●\s*/, ''))
        .filter(Boolean);
      const parsed: ServiceRow[] = rawLines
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
      servicesCache.set(reqSig, { units: parsed });
      setUnits(parsed);
    } catch (e) {
      if (activeSigRef.current !== reqSig) return;
      if (!silent) toast(`Failed: ${String(e)}`);
      if (!servicesCache.has(reqSig)) setUnits([]);
    } finally {
      if (activeSigRef.current === reqSig) setLoading(false);
    }
  };

  useEffect(() => {
    setExpandedUnit(null);
    if (!node) {
      setUnits([]);
      setLoading(false);
      return;
    }
    const hit = servicesCache.get(sig);
    if (hit) {
      setUnits(hit.units);
      setLoading(false);
      loadUnits(true);
    } else {
      setUnits([]);
      setLoading(true);
      loadUnits(false);
    }
  }, [sig]);

  const fetchUnitStatus = async (unit: string) => {
    if (!node) return;
    const quoted = quoteSystemdUnit(unit);
    if (!quoted) return;
    const reqSig = sig;
    const cacheKey = `${reqSig}:${unit}`;
    const res = await api
      .exec(node.id, `systemctl status ${quoted} --no-pager -n 12 2>&1`)
      .catch((e) => ({ stdout: String(e), stderr: '', exit_code: 1, duration_ms: 0 }));
    if (activeSigRef.current !== reqSig) return;
    const out = (res.stdout || res.stderr || '(empty)').trim();
    serviceDetailCache.set(cacheKey, out);
    setUnitDetail((m) => ({ ...m, [cacheKey]: out }));
  };

  const toggleExpand = (unit: string) => {
    if (expandedUnit === unit) {
      setExpandedUnit(null);
      return;
    }
    const cacheKey = `${sig}:${unit}`;
    const hit = serviceDetailCache.get(cacheKey);
    if (hit !== undefined && unitDetail[cacheKey] === undefined) {
      setUnitDetail((m) => ({ ...m, [cacheKey]: hit }));
    }
    setExpandedUnit(unit);
    fetchUnitStatus(unit);
  };

  const act = async (unit: string, op: 'restart' | 'stop' | 'start') => {
    if (!node) return;
    const quoted = quoteSystemdUnit(unit);
    if (!quoted) {
      toast('Invalid systemd unit name');
      return;
    }
    // P2-06: Per-unit busy lock so operating on one unit never silently drops clicks on another unit!
    const unitLock = `${sig}:${unit}`;
    if (busyOps[unitLock]) return;
    setBusyOps((prev) => ({ ...prev, [unitLock]: op }));
    try {
      const res = await api.exec(node.id, `systemctl ${op} ${quoted}`, nodeTargetFingerprint(node));
      if (res.exit_code !== 0) {
        toast(`Failed: ${res.stderr.trim() || `${op} ${unit}`}`);
      }
      await loadUnits(true);
      if (expandedUnit === unit) {
        await fetchUnitStatus(unit);
      }
    } finally {
      setBusyOps((prev) => {
        const next = { ...prev };
        delete next[unitLock];
        return next;
      });
    }
  };

  const q = query.trim().toLowerCase();
  const isUnitRunningOrTransitioning = (active: string) =>
    active === 'active' || active === 'activating' || active === 'reloading';
  const filtered = units.filter((u) => {
    if (filter === 'active' && !isUnitRunningOrTransitioning(u.active)) return false;
    if (filter === 'inactive' && isUnitRunningOrTransitioning(u.active)) return false;
    if (!q) return true;
    return u.unit.toLowerCase().includes(q) || u.desc.toLowerCase().includes(q);
  });
  const infra = filtered.filter((u) => INFRA_RE.test(u.unit));
  const allApps = filtered.filter((u) => !INFRA_RE.test(u.unit));
  const apps = allApps.slice(0, MAX_RENDER_UNITS);
  const renderCapped = allApps.length > MAX_RENDER_UNITS;

  const renderRow = (u: ServiceRow) => {
    const running = u.active === 'active';
    const transitioning =
      u.active === 'activating' || u.active === 'reloading' || u.active === 'deactivating';
    const canStop = running || u.active === 'activating' || u.active === 'reloading';
    const failed = u.active === 'failed';
    const quotedUnit = quoteSystemdUnit(u.unit);
    const unitLock = `${sig}:${u.unit}`;
    const unitBusyOp = busyOps[unitLock];
    const expanded = expandedUnit === u.unit;
    const detailKey = `${sig}:${u.unit}`;
    const detail = unitDetail[detailKey] ?? serviceDetailCache.get(detailKey);

    return (
      <div key={u.unit} className="group">
        <div className="px-4 py-2.5 flex items-center justify-between gap-3 hover:bg-[var(--surface-alt)] transition-colors">
          <button
            type="button"
            onClick={() => toggleExpand(u.unit)}
            className="flex items-center gap-3 min-w-0 flex-1 text-left cursor-pointer"
          >
            <ChevronRight
              size={13}
              className={`ink-muted shrink-0 transition-transform duration-150 ${expanded ? 'rotate-90' : ''}`}
            />
            <span
              className={`${
                failed
                  ? 'dot-danger'
                  : transitioning
                    ? 'dot-warn'
                    : running
                      ? 'dot-healthy'
                      : 'dot-off'
              } shrink-0`}
            />
            <span className="mono text-xs font-semibold truncate" title={u.unit}>
              {u.unit.replace(/\.service$/, '')}
            </span>
            <span className="text-xs ink-muted truncate hidden sm:inline" title={u.desc}>
              {u.desc}
            </span>
          </button>

          <div className="flex items-center gap-2 shrink-0 text-xs">
            <span
              className={`mono text-[11px] ${
                failed ? 'text-danger font-semibold' : 'ink-muted'
              }`}
            >
              {u.sub}
            </span>

            <div
              className={`w-[154px] flex items-center justify-end gap-1 transition-opacity ${
                unitBusyOp
                  ? 'opacity-100'
                  : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
              }`}
            >
              <button
                type="button"
                onClick={() => {
                  if (!quotedUnit) return;
                  onOpenLogs(`journalctl · ${u.unit}`, async (tail) => {
                    const r = await api.exec(nodeId, `journalctl -u ${quotedUnit} -n ${tail} --no-pager`);
                    if (r.exit_code !== 0 && !r.stdout.trim()) {
                      throw new Error(r.stderr.trim() || 'journalctl failed');
                    }
                    return r.stdout || r.stderr;
                  });
                }}
                className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer"
              >
                Logs
              </button>
              <button
                type="button"
                disabled={Boolean(unitBusyOp)}
                onClick={() => act(u.unit, 'restart')}
                className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-50"
              >
                {unitBusyOp === 'restart' ? '…' : 'Restart'}
              </button>
              <button
                type="button"
                disabled={Boolean(unitBusyOp)}
                onClick={() => act(u.unit, canStop ? 'stop' : 'start')}
                className="btn-ghost px-2 py-0.5 text-[11px] cursor-pointer disabled:opacity-50"
              >
                {unitBusyOp === 'stop' || unitBusyOp === 'start'
                  ? '…'
                  : canStop
                    ? 'Stop'
                    : 'Start'}
              </button>
            </div>
          </div>
        </div>

        <div className="koma-collapse" data-open={expanded}>
          <div className="koma-collapse-inner">
            <div className="px-9 pb-3 pt-2 surface-alt border-t hairline">
              {detail === undefined ? (
                <TermSkeleton lines={5} className="h-40 p-3.5 rounded-lg" />
              ) : (
                <pre
                  className="h-40 p-3 rounded-lg mono text-[11px] leading-5 overflow-y-auto whitespace-pre-wrap break-all"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  {detail}
                </pre>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <h1 className="text-lg font-bold tracking-tight">Services</h1>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter services…"
            className="w-44 sm:w-52 px-3 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(
              [
                ['all', 'All'],
                ['active', 'Running'],
                ['inactive', 'Stopped'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`${filter === k ? 'btn-primary' : 'seg-off'} px-2.5 py-1 text-xs cursor-pointer`}
              >
                {lbl}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => loadUnits(false)}
            title="Refresh"
            className="btn-ghost p-1.5 cursor-pointer"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {!nodeId ? (
        <div className="panel-card p-10 text-center text-xs ink-muted">Connect an SSH host first</div>
      ) : loading ? (
        <div className="panel-card divide-y divide-[var(--line)]">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="px-4 py-3 flex items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="skel h-2.5 w-2.5 rounded-full" />
                <span className="skel h-3.5 w-40" />
                <span className="skel h-3 w-56 hidden sm:inline-block" />
              </div>
              <span className="skel h-4 w-20" />
            </div>
          ))}
        </div>
      ) : (
        <div className="space-y-4">
          {renderCapped && (
            <div className="px-3 py-2 rounded-lg bg-accent-soft text-xs font-medium">
              Showing {MAX_RENDER_UNITS} of {allApps.length} matching services (all {units.length} units indexed — type in Filter to search any service).
            </div>
          )}

          {infra.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium ink-muted px-1">Infrastructure ({infra.length})</div>
              <div className="panel-card divide-y divide-[var(--line)]">{infra.map(renderRow)}</div>
            </div>
          )}

          <div className="space-y-1.5">
            <div className="text-xs font-medium ink-muted px-1">System &amp; Applications ({allApps.length})</div>
            <div className="panel-card divide-y divide-[var(--line)]">
              {apps.length === 0 ? (
                <div className="py-10 text-center text-xs ink-muted">No matching systemd services</div>
              ) : (
                apps.map(renderRow)
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
