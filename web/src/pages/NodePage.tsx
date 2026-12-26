import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Sparkline } from '../components/Sparkline';
import type { GuardTab } from '../modals/GuardModal';
import type { NodeItem, NodeTelemetry, TabId } from '../types/koma';

interface NodePageProps {
  node: NodeItem | null;
  onOpenAddNode: () => void;
  onOpenGuard: (tab: GuardTab) => void;
  onSwitchTab: (tab: TabId) => void;
  toast: (msg: string) => void;
}

export function NodePage({ node, onOpenAddNode, onOpenGuard, onSwitchTab, toast }: NodePageProps) {
  const [tel, setTel] = useState<NodeTelemetry | null>(null);
  const [live, setLive] = useState(true);
  const [series, setSeries] = useState<{ cpu: number[]; mem: number[]; net: number[] }>({
    cpu: [],
    mem: [],
    net: [],
  });
  const [netRates, setNetRates] = useState({ rx: 0, tx: 0 });
  const lastNetRef = useRef<{ node: string; ts: number; rx: number; tx: number } | null>(null);
  const inFlightRef = useRef(false);

  const poll = async (silent = false) => {
    if (!node || inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const now = Date.now();
      const t = await api.telemetry(node.id);
      setTel(t);
      if (t.live) {
        const memPct = t.mem_total_mb ? Math.round((t.mem_used_mb / t.mem_total_mb) * 100) : 0;
        let rx = 0;
        let tx = 0;
        const prev = lastNetRef.current;
        if (prev && prev.node === node.id && now > prev.ts) {
          const dt = (now - prev.ts) / 1000;
          rx = Math.max(0, Math.round((t.net_rx_bytes - prev.rx) / 1024 / dt));
          tx = Math.max(0, Math.round((t.net_tx_bytes - prev.tx) / 1024 / dt));
        }
        lastNetRef.current = { node: node.id, ts: now, rx: t.net_rx_bytes, tx: t.net_tx_bytes };
        setNetRates({ rx, tx });
        setSeries((s) => ({
          cpu: [...s.cpu, Math.round(t.cpu_pct)].slice(-24),
          mem: [...s.mem, memPct].slice(-24),
          net: [...s.net, rx + tx].slice(-24),
        }));
      }
    } catch {
      if (!silent) toast('ERR // TELEMETRY FAILED');
    } finally {
      inFlightRef.current = false;
    }
  };

  useEffect(() => {
    setTel(null);
    setSeries({ cpu: [], mem: [], net: [] });
    setNetRates({ rx: 0, tx: 0 });
    lastNetRef.current = null;
    if (node) poll(false);
  }, [node?.id]);

  useEffect(() => {
    if (!node || !live) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') poll(true);
    }, 3000);
    return () => clearInterval(id);
  }, [node?.id, live]);

  const reloadDaemon = async (unit: string) => {
    if (!node) return;
    const res = await api.exec(node.id, `systemctl reload-or-restart ${unit}`);
    toast(res.exit_code === 0 ? `RELOADED // ${unit}` : `ERR // ${unit}`);
  };

  const fmtNet = (k: number) => (k >= 1024 ? `${(k / 1024).toFixed(1)}M/s` : `${k}K/s`);

  if (!node) {
    return (
      <section className="page-enter space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
          <div className="flex items-center gap-3 min-w-0">
            <h1 className="text-xl font-extrabold tracking-tight uppercase shrink-0">NODE</h1>
            <span className="mono text-xs ink-muted truncate">NO NODE SELECTED</span>
          </div>
        </div>
        <div className="panel-card p-10 text-center space-y-3 mono">
          <div className="text-sm font-extrabold uppercase tracking-wider">NO SSH NODE REGISTERED</div>
          <div className="text-xs ink-muted">IMPORT FROM ~/.ssh/config OR ADD A HOST TO COLLECT LIVE TELEMETRY</div>
          <div className="pt-1">
            <button type="button" onClick={onOpenAddNode} className="btn-accent px-4 py-2 text-xs uppercase cursor-pointer">
              + ADD NODE
            </button>
          </div>
        </div>
      </section>
    );
  }

  const memPct = tel?.mem_total_mb ? Math.round((tel.mem_used_mb / tel.mem_total_mb) * 100) : 0;

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-xl font-extrabold tracking-tight uppercase shrink-0">NODE</h1>
          <span
            className="mono text-xs ink-muted truncate"
            title={
              tel?.live
                ? `${tel.os_pretty} · ${tel.cores}C ${Math.round(tel.mem_total_mb / 1024)}G · ${node.id}`
                : `${node.id} · ${node.user}@${node.host}:${node.port}`
            }
          >
            {tel?.live
              ? `${tel.os_pretty} · ${tel.cores}C ${Math.round(tel.mem_total_mb / 1024)}G · ${node.id}`
              : `${node.id} · ${node.user}@${node.host}:${node.port}`}
          </span>
        </div>
        <div className="flex items-center gap-3 mono text-xs font-bold">
          <span>
            LOAD <span className="accent">{tel ? tel.load_avg : 'FETCHING...'}</span>
          </span>
          <span className="ink-muted hidden sm:inline">|</span>
          <span className="hidden sm:inline">PROCS {tel ? tel.proc_count : '—'}</span>
          <span className="ink-muted hidden sm:inline">|</span>
          <span className="hidden sm:inline">TCP {tel ? tel.tcp_count : '—'}</span>
          <button
            type="button"
            onClick={() => setLive((v) => !v)}
            className={`${live ? 'btn-accent' : 'btn-ghost'} w-24 py-1 text-center text-[10px] uppercase cursor-pointer`}
          >
            {live ? '● LIVE 3S' : 'PAUSED'}
          </button>
          <button
            type="button"
            onClick={() => poll(false)}
            className="btn-ghost px-2.5 py-1 text-[10px] uppercase cursor-pointer"
          >
            ↻
          </button>
        </div>
      </div>

      {/* 4 Industrial KPI Cards with Real Live SVG Sparklines */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="panel-card p-4 space-y-2.5">
          <div className="flex justify-between items-baseline">
            <span className="mono text-[11px] font-bold tracking-[0.14em] uppercase ink-muted">CPU UTIL</span>
            <span className="mono text-2xl font-extrabold tracking-tight">
              {tel?.live ? `${Math.round(tel.cpu_pct)}%` : '—'}
            </span>
          </div>
          <Sparkline data={series.cpu} maxVal={100} />
          <div className="flex justify-between mono text-[11px] font-semibold ink-soft pt-1 border-t hairline">
            <span>{tel?.live ? `USR ${tel.cpu_usr.toFixed(1)}% · SYS ${tel.cpu_sys.toFixed(1)}%` : 'USR — · SYS —'}</span>
            <span>{tel?.live ? `IOW ${tel.cpu_iow.toFixed(1)}%` : 'IOW —'}</span>
          </div>
        </div>

        <div className="panel-card p-4 space-y-2.5">
          <div className="flex justify-between items-baseline">
            <span className="mono text-[11px] font-bold tracking-[0.14em] uppercase ink-muted">MEMORY</span>
            <span className="mono text-2xl font-extrabold tracking-tight">{tel?.live ? `${memPct}%` : '—'}</span>
          </div>
          <Sparkline data={series.mem} maxVal={100} />
          <div className="flex justify-between mono text-[11px] font-semibold ink-soft pt-1 border-t hairline">
            <span>
              {tel?.live
                ? `${(tel.mem_used_mb / 1024).toFixed(2)} / ${(tel.mem_total_mb / 1024).toFixed(2)} GB`
                : '—'}
            </span>
            <span>{tel?.live ? `CACHE ${tel.mem_cache_mb}M` : 'CACHE —'}</span>
          </div>
        </div>

        <div className="panel-card p-4 space-y-2.5">
          <div className="flex justify-between items-baseline">
            <span className="mono text-[11px] font-bold tracking-[0.14em] uppercase ink-muted">NET I/O</span>
            <span className="mono text-2xl font-extrabold tracking-tight accent">
              {tel?.live ? fmtNet(netRates.rx + netRates.tx) : '—'}
            </span>
          </div>
          <Sparkline data={series.net} maxVal={64} accent />
          <div className="flex justify-between mono text-[11px] font-semibold ink-soft pt-1 border-t hairline">
            <span>↓ {fmtNet(netRates.rx)}</span>
            <span>↑ {fmtNet(netRates.tx)}</span>
          </div>
        </div>

        <div className="panel-card p-4 space-y-2.5">
          <div className="flex justify-between items-baseline">
            <span className="mono text-[11px] font-bold tracking-[0.14em] uppercase ink-muted">STORAGE</span>
            <span className="mono text-2xl font-extrabold tracking-tight">
              {tel?.live ? `${tel.disk_pct}%` : '—'}
            </span>
          </div>
          <div className="py-2 space-y-2">
            <div className="bar-track">
              <div className="bar-fill-accent" style={{ width: `${tel?.disk_pct ?? 0}%` }} />
            </div>
            <div className="flex justify-between mono text-[11px] font-semibold gap-2">
              <span className="truncate" title={tel?.disk_dev || '/'}>
                {tel?.disk_dev || '/'}
              </span>
              <span className="shrink-0">{tel?.live ? `${tel.disk_used} / ${tel.disk_total}` : '—'}</span>
            </div>
            <div className="flex justify-between mono text-[11px] ink-muted gap-2">
              <span>INODES {tel?.disk_inodes || '—'}</span>
              <span className="truncate" title={tel?.uptime || ''}>
                {tel?.uptime || '—'}
              </span>
            </div>
          </div>
          <div className="flex justify-between mono text-[11px] font-semibold ink-soft pt-1 border-t hairline">
            <span>{tel?.live ? `${tel.cores} vCPU · ${node.user}` : '—'}</span>
            <span>SSH LIVE</span>
          </div>
        </div>
      </div>

      {/* Middle 3-Column Dense Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div className="lg:col-span-5 panel-card flex flex-col">
          <div className="px-4 py-2.5 border-b hairline surface-alt mono text-xs font-extrabold tracking-[0.14em] uppercase">
            PROCESSES
          </div>
          <div className="overflow-y-auto max-h-56">
            <table className="w-full table-fixed text-left border-collapse mono text-xs">
              <thead>
                <tr className="border-b hairline text-[10px] uppercase ink-muted">
                  <th className="py-2 px-3 font-bold w-16">PID</th>
                  <th className="py-2 px-3 font-bold">PROC</th>
                  <th className="py-2 px-3 font-bold text-right w-16">CPU</th>
                  <th className="py-2 px-3 font-bold text-right w-16">RSS</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--line)]">
                {!tel?.processes?.length ? (
                  <tr>
                    <td colSpan={4} className="py-6 text-center ink-muted">
                      {tel?.error || 'LOADING...'}
                    </td>
                  </tr>
                ) : (
                  tel.processes.map((p) => (
                    <tr key={p.pid} className="hover:bg-[var(--surface-alt)]">
                      <td className="py-2 px-3 ink-muted">{p.pid}</td>
                      <td className="py-2 px-3 font-bold truncate" title={p.cmd}>
                        {p.cmd}
                      </td>
                      <td className="py-2 px-3 text-right font-bold accent">{p.cpu}</td>
                      <td className="py-2 px-3 text-right font-semibold">{p.rss_mb}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <div className="lg:col-span-3 panel-card flex flex-col">
          <div className="px-4 py-2.5 border-b hairline surface-alt flex items-center justify-between">
            <span className="mono text-xs font-extrabold tracking-[0.14em] uppercase">PORTS</span>
            <button
              type="button"
              onClick={() => onOpenGuard('firewall')}
              className="mono text-[10px] font-bold accent hover:underline cursor-pointer"
            >
              FIREWALL →
            </button>
          </div>
          <div className="divide-y divide-[var(--line)] mono text-xs px-4 max-h-56 overflow-y-auto">
            {!tel?.ports?.length ? (
              <div className="py-6 text-center ink-muted">—</div>
            ) : (
              tel.ports.map((pt, idx) => {
                const isPub = pt.startsWith('0.0.0.0:') || pt.startsWith('[::]:') || pt.startsWith('*:');
                return (
                  <div key={`${pt}-${idx}`} className="py-2 flex justify-between items-center gap-2">
                    <span className="font-bold truncate" title={pt}>
                      {pt}
                    </span>
                    <span
                      className={`w-16 text-center text-[10px] font-bold py-0.5 rounded-md shrink-0 ${
                        isPub ? 'border strong-border' : 'ink-muted'
                      }`}
                    >
                      {isPub ? 'PUBLIC' : 'LOCAL'}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>

        <div className="lg:col-span-4 panel-card flex flex-col">
          <div className="px-4 py-2.5 border-b hairline surface-alt flex items-center justify-between">
            <span className="mono text-xs font-extrabold tracking-[0.14em] uppercase">DAEMONS</span>
            <button
              type="button"
              onClick={() => onSwitchTab('services')}
              className="mono text-[10px] font-bold accent hover:underline cursor-pointer"
            >
              ALL →
            </button>
          </div>
          <div className="divide-y divide-[var(--line)] mono text-xs px-4 max-h-56 overflow-y-auto">
            {!tel?.daemons?.length ? (
              <div className="py-6 text-center ink-muted">—</div>
            ) : (
              tel.daemons.map((d) => (
                <div key={d.name} className="py-2 flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="dot-live shrink-0" />
                    <span className="font-bold truncate" title={d.name}>
                      {d.name}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => reloadDaemon(d.name)}
                    className="btn-ghost w-16 py-0.5 text-center text-[10px] uppercase shrink-0 cursor-pointer"
                  >
                    RELOAD
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
