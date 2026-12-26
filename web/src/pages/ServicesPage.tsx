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

export function ServicesPage({ nodeId, onOpenLogs, toast }: ServicesPageProps) {
  const [units, setUnits] = useState<ServiceRow[]>([]);
  const [filter, setFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [loading, setLoading] = useState(false);

  const loadUnits = async () => {
    if (!nodeId) return;
    setLoading(true);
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
      setUnits(parsed);
    } catch {
      setUnits([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (nodeId) loadUnits();
    else setUnits([]);
  }, [nodeId]);

  const act = async (unit: string, op: 'restart' | 'stop' | 'start') => {
    const res = await api.exec(nodeId, `systemctl ${op} ${unit}`);
    toast(res.exit_code === 0 ? `${op.toUpperCase()} // ${unit}` : `ERR // ${op.toUpperCase()} ${unit}`);
    loadUnits();
  };

  const filtered = units.filter((u) =>
    filter === 'all' ? true : filter === 'active' ? u.active === 'active' : u.active !== 'active',
  );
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
            onClick={() => act(u.unit, 'restart')}
            className="btn-ghost w-20 py-1.5 text-center text-[11px] uppercase cursor-pointer"
          >
            RESTART
          </button>
          <button
            type="button"
            onClick={() => act(u.unit, running ? 'stop' : 'start')}
            className={`${running ? 'btn-ghost' : 'btn-accent'} w-16 py-1.5 text-center text-[11px] uppercase cursor-pointer`}
          >
            {running ? 'STOP' : 'START'}
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">SERVICES</h1>
        <div className="flex items-center gap-2 mono text-xs">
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
            onClick={loadUnits}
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
        <div className="panel-card p-8 text-center mono text-xs ink-muted">LOADING SYSTEMD UNITS...</div>
      ) : (
        <>
          <div className="space-y-3">
            <div className="mono text-xs font-extrabold tracking-[0.14em] uppercase accent">
              INFRA ({infra.length})
            </div>
            <div className="space-y-2.5">
              {infra.length ? (
                infra.map((u) => renderCard(u, true))
              ) : (
                <div className="panel-card p-5 mono text-xs ink-muted">NO INFRA SERVICES DETECTED ON NODE</div>
              )}
            </div>
          </div>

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
