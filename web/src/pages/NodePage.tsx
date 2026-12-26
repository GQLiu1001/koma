import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, Pause, Play, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import type { GuardTab } from '../modals/GuardModal';
import { nodeSignature, type NodeItem, type NodeTelemetry, type ProcRow, type TabId } from '../types/koma';

interface NodePageProps {
  booting?: boolean;
  node: NodeItem | null;
  onOpenAddNode: () => void;
  onOpenGuard: (tab: GuardTab) => void;
  onSwitchTab: (tab: TabId) => void;
  toast: (msg: string) => void;
}

type MetricKey = 'cpu' | 'memory' | 'network' | 'disk';

interface TelemetrySample {
  timeLabel: string;
  cpu: number;
  cpuUsr: number;
  cpuSys: number;
  cpuIow: number;
  memPct: number;
  memUsedMb: number;
  memTotalMb: number;
  netKbps: number;
  rxKbps: number;
  txKbps: number;
  diskPct: number;
  processes: ProcRow[];
}

interface NodeCacheEntry {
  tel: NodeTelemetry;
  samples: TelemetrySample[];
  lastNet: { sig: string; ts: number; rx: number; tx: number } | null;
}

const MAX_SAMPLES = 60;
const nodeCache = new Map<string, NodeCacheEntry>();

function classifyPortScope(pt: string): 'Public' | 'Local' | 'Interface' {
  if (pt.startsWith('127.') || pt.startsWith('[::1]:') || pt.startsWith('localhost:')) {
    return 'Local';
  }
  if (pt.startsWith('0.0.0.0:') || pt.startsWith('[::]:') || pt.startsWith('*:')) {
    return 'Public';
  }
  return 'Interface';
}

function fmtRate(kbps: number): string {
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(2)} MB/s`;
  return `${kbps} KB/s`;
}

function fmtAxisRate(kbps: number): string {
  if (kbps >= 1024) return `${(kbps / 1024).toFixed(1)}M`;
  return `${Math.round(kbps)}K`;
}

function nowTimeLabel(): string {
  const d = new Date();
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

function SegmentedBar({ pct, warnAt = 80 }: { pct: number; warnAt?: number }) {
  const blocks = 10;
  const filled = Math.round((Math.min(100, Math.max(0, pct)) / 100) * blocks);
  const hot = pct >= warnAt;
  return (
    <div className="w-full grid grid-cols-10 gap-1">
      {Array.from({ length: blocks }).map((_, i) => (
        <span
          key={i}
          className="h-2 rounded-[2px] transition-colors"
          style={{
            background:
              i < filled ? (hot ? 'var(--accent)' : 'var(--ink-soft)') : 'var(--line)',
            opacity: i < filled ? 0.92 : 0.45,
          }}
        />
      ))}
    </div>
  );
}

function MiniLine({ values, active }: { values: number[]; active?: boolean }) {
  const pts = values.length < 2 ? [0, 0] : values.slice(-28);
  const hi = Math.max(64, ...pts, 1);
  const w = 160;
  const h = 16;
  const step = w / (pts.length - 1);
  const d = pts
    .map((v, i) => `${i === 0 ? 'M' : 'L'}${(i * step).toFixed(1)},${(h - 2 - (v / hi) * (h - 4)).toFixed(1)}`)
    .join(' ');
  return (
    <svg className="w-full h-4 block" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <path
        d={d}
        fill="none"
        stroke={active ? 'var(--ink)' : 'var(--ink-soft)'}
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function NodePage({
  booting = false,
  node,
  onOpenAddNode,
  onOpenGuard,
  onSwitchTab,
  toast,
}: NodePageProps) {
  const sig = nodeSignature(node);
  const initial = sig ? nodeCache.get(sig) : undefined;

  const [boundSig, setBoundSig] = useState(sig);
  const [tel, setTel] = useState<NodeTelemetry | null>(initial?.tel ?? null);
  const [samples, setSamples] = useState<TelemetrySample[]>(initial?.samples ?? []);
  const [activeMetric, setActiveMetric] = useState<MetricKey>('cpu');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [expandedPid, setExpandedPid] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const [busyDaemon, setBusyDaemon] = useState<string | null>(null);

  if (boundSig !== sig) {
    setBoundSig(sig);
    setTel(initial?.tel ?? null);
    setSamples(initial?.samples ?? []);
    setHoverIdx(null);
    setExpandedPid(null);
  }

  const lastNetRef = useRef<{ sig: string; ts: number; rx: number; tx: number } | null>(
    initial?.lastNet ?? null,
  );
  const inFlightRef = useRef(false);
  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;

  const poll = async (silent = false) => {
    if (!node || inFlightRef.current) return;
    const reqNodeId = node.id;
    const reqSig = sig;
    inFlightRef.current = true;
    try {
      const now = Date.now();
      const t = await api.telemetry(reqNodeId);
      if (activeSigRef.current !== reqSig) return;
      setTel(t);
      if (t.live) {
        const memPct = t.mem_total_mb ? Math.round((t.mem_used_mb / t.mem_total_mb) * 100) : 0;
        let rx = 0;
        let tx = 0;
        const prev = lastNetRef.current;
        if (prev && prev.sig === reqSig && now > prev.ts) {
          const dt = (now - prev.ts) / 1000;
          rx = Math.max(0, Math.round((t.net_rx_bytes - prev.rx) / 1024 / dt));
          tx = Math.max(0, Math.round((t.net_tx_bytes - prev.tx) / 1024 / dt));
        }
        const nextLastNet = { sig: reqSig, ts: now, rx: t.net_rx_bytes, tx: t.net_tx_bytes };
        lastNetRef.current = nextLastNet;

        const snap: TelemetrySample = {
          timeLabel: nowTimeLabel(),
          cpu: Math.round(t.cpu_pct * 10) / 10,
          cpuUsr: t.cpu_usr,
          cpuSys: t.cpu_sys,
          cpuIow: t.cpu_iow,
          memPct,
          memUsedMb: t.mem_used_mb,
          memTotalMb: t.mem_total_mb,
          netKbps: rx + tx,
          rxKbps: rx,
          txKbps: tx,
          diskPct: t.disk_pct,
          processes: t.processes || [],
        };

        setSamples((prevList) => {
          const next = [...prevList, snap].slice(-MAX_SAMPLES);
          nodeCache.set(reqSig, { tel: t, samples: next, lastNet: nextLastNet });
          return next;
        });
      }
    } catch {
      if (!silent) toast('Telemetry refresh failed');
    } finally {
      inFlightRef.current = false;
    }
  };

  useEffect(() => {
    inFlightRef.current = false;
    setHoverIdx(null);
    setExpandedPid(null);
    if (!node) {
      setTel(null);
      setSamples([]);
      lastNetRef.current = null;
      return;
    }
    const cached = nodeCache.get(sig);
    if (cached) {
      setTel(cached.tel);
      setSamples(cached.samples);
      lastNetRef.current = cached.lastNet;
      poll(true);
    } else {
      setTel(null);
      setSamples([]);
      lastNetRef.current = null;
      poll(false);
    }
  }, [sig]);

  useEffect(() => {
    if (!node || !live) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') poll(true);
    }, 3000);
    return () => clearInterval(id);
  }, [sig, live]);

  const reloadOrRestartDaemon = async (unit: string) => {
    if (!node || busyDaemon) return;
    const clean = unit.replace(/[^a-zA-Z0-9._@-]/g, '');
    setBusyDaemon(unit);
    try {
      const cmd = `if [ "$(systemctl show -p CanReload --value '${clean}' 2>/dev/null)" = "yes" ]; then systemctl reload '${clean}' && echo "ACTION:Reloaded"; else systemctl restart '${clean}' && echo "ACTION:Restarted"; fi`;
      const res = await api.exec(node.id, cmd);
      if (res.exit_code === 0) {
        const mode = res.stdout.includes('ACTION:Reloaded') ? 'Reloaded' : 'Restarted';
        toast(`${mode} ${unit}`);
      } else {
        toast(`Failed: ${res.stderr.trim() || unit}`);
      }
    } finally {
      setBusyDaemon(null);
    }
  };

  // Pad samples left to MAX_SAMPLES slots so chart columns stay fixed-scale like Activity Monitor
  const paddedSamples = useMemo(() => {
    const padCount = Math.max(0, MAX_SAMPLES - samples.length);
    const nulls: (TelemetrySample | null)[] = Array(padCount).fill(null);
    return [...nulls, ...samples];
  }, [samples]);

  const inspectedSample: TelemetrySample | null =
    (hoverIdx !== null ? paddedSamples[hoverIdx] : null) ?? samples[samples.length - 1] ?? null;

  if (!node && !booting) {
    return (
      <section className="page-enter space-y-5">
        <div className="flex items-center justify-between border-b hairline pb-3 min-h-[48px]">
          <h1 className="text-lg font-semibold tracking-tight">Node</h1>
        </div>
        <div className="panel-card p-12 text-center space-y-3">
          <div className="text-sm font-semibold">No SSH host connected</div>
          <div className="text-xs ink-muted max-w-md mx-auto">
            Import hosts from <code className="mono">~/.ssh/config</code> or add a server manually to stream live system telemetry.
          </div>
          <div className="pt-2">
            <button type="button" onClick={onOpenAddNode} className="btn-accent px-4 py-2 text-xs cursor-pointer">
              Add SSH Host
            </button>
          </div>
        </div>
      </section>
    );
  }

  const isLoading = booting || !node || !tel;
  const memPct = inspectedSample
    ? inspectedSample.memPct
    : tel?.mem_total_mb
      ? Math.round((tel.mem_used_mb / tel.mem_total_mb) * 100)
      : 0;

  // Compute Hero Chart series & formatting for activeMetric
  const chartValues = paddedSamples.map((s) => {
    if (!s) return null;
    if (activeMetric === 'cpu') return s.cpu;
    if (activeMetric === 'memory') return s.memPct;
    if (activeMetric === 'disk') return s.diskPct;
    return s.netKbps;
  });

  const maxChartVal =
    activeMetric === 'network'
      ? Math.max(128, ...samples.map((s) => s.netKbps), 1)
      : 100;

  const warnThreshold =
    activeMetric === 'cpu'
      ? 70
      : activeMetric === 'memory'
        ? 82
        : activeMetric === 'disk'
          ? 85
          : maxChartVal * 0.78;

  const heroTitle =
    activeMetric === 'cpu'
      ? 'CPU'
      : activeMetric === 'memory'
        ? 'Memory'
        : activeMetric === 'network'
          ? 'Network'
          : 'Disk';

  const heroBigValue = (() => {
    if (!tel || !tel.live) return 'Offline';
    if (activeMetric === 'cpu') return `${Math.round(inspectedSample?.cpu ?? tel.cpu_pct)}%`;
    if (activeMetric === 'memory') {
      const usedG = ((inspectedSample?.memUsedMb ?? tel.mem_used_mb) / 1024).toFixed(2);
      const totG = ((inspectedSample?.memTotalMb ?? tel.mem_total_mb) / 1024).toFixed(1);
      return `${usedG} / ${totG} GB`;
    }
    if (activeMetric === 'network') return fmtRate(inspectedSample?.netKbps ?? 0);
    return `${inspectedSample?.diskPct ?? tel.disk_pct}%`;
  })();

  const heroSubText = (() => {
    if (!tel || !tel.live) return tel?.error || 'SSH connection unreachable';
    if (activeMetric === 'cpu') {
      const u = (inspectedSample?.cpuUsr ?? tel.cpu_usr).toFixed(1);
      const s = (inspectedSample?.cpuSys ?? tel.cpu_sys).toFixed(1);
      const w = (inspectedSample?.cpuIow ?? tel.cpu_iow).toFixed(1);
      return `usr ${u}% · sys ${s}% · iowait ${w}% · load ${tel.load_avg}`;
    }
    if (activeMetric === 'memory') {
      return `${memPct}% utilized · page cache ${tel.mem_cache_mb} MB`;
    }
    if (activeMetric === 'network') {
      return `↓ ${fmtRate(inspectedSample?.rxKbps ?? 0)}   ↑ ${fmtRate(inspectedSample?.txKbps ?? 0)} · ${tel.tcp_count} TCP sockets`;
    }
    return `${tel.disk_dev} · ${tel.disk_used} / ${tel.disk_total} · inodes ${tel.disk_inodes}`;
  })();

  const metricTabs: { key: MetricKey; label: string; summary: string; pct?: number; warn?: number }[] = [
    {
      key: 'cpu',
      label: 'CPU',
      summary: tel?.live ? `${Math.round(inspectedSample?.cpu ?? tel.cpu_pct)}%` : '—',
      pct: inspectedSample?.cpu ?? tel?.cpu_pct ?? 0,
      warn: 70,
    },
    {
      key: 'memory',
      label: 'Memory',
      summary: tel?.live
        ? `${((inspectedSample?.memUsedMb ?? tel.mem_used_mb) / 1024).toFixed(1)} / ${(
            (inspectedSample?.memTotalMb ?? tel.mem_total_mb) / 1024
          ).toFixed(1)} GB`
        : '—',
      pct: memPct,
      warn: 82,
    },
    {
      key: 'network',
      label: 'Network',
      summary: tel?.live ? fmtRate(inspectedSample?.netKbps ?? 0) : '—',
    },
    {
      key: 'disk',
      label: 'Disk',
      summary: tel?.live ? `${inspectedSample?.diskPct ?? tel.disk_pct}%` : '—',
      pct: inspectedSample?.diskPct ?? tel?.disk_pct ?? 0,
      warn: 85,
    },
  ];

  const rawProcs = inspectedSample?.processes ?? tel?.processes ?? [];
  const frozenOrderRef = useRef<string[]>([]);

  // Freeze process row order while a row is expanded so 3s telemetry polling updates bars in place without jumping rows
  const displayedProcs = useMemo(() => {
    if (!expandedPid || hoverIdx !== null) {
      frozenOrderRef.current = rawProcs.map((p) => p.pid);
      return rawProcs;
    }
    const order = frozenOrderRef.current;
    if (!order.length) return rawProcs;
    const byPid = new Map(rawProcs.map((p) => [p.pid, p]));
    const anchored: ProcRow[] = [];
    for (const pid of order) {
      const hit = byPid.get(pid);
      if (hit) {
        anchored.push(hit);
        byPid.delete(pid);
      }
    }
    for (const rest of byPid.values()) {
      anchored.push(rest);
    }
    return anchored;
  }, [rawProcs, expandedPid, hoverIdx]);

  const skelRows = [0, 1, 2, 3, 4];

  // SVG Hero Chart coordinates
  const svgW = 720;
  const svgH = 172;
  const padL = 40;
  const padR = 8;
  const padT = 12;
  const padB = 14;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const colStep = plotW / MAX_SAMPLES;

  const linePoints: string[] = [];
  chartValues.forEach((v, idx) => {
    if (v === null) return;
    const x = padL + idx * colStep + colStep / 2;
    const y = padT + plotH - (Math.min(v, maxChartVal) / maxChartVal) * plotH;
    linePoints.push(`${linePoints.length === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
  });

  const anySpike = chartValues.some((v) => v !== null && v >= warnThreshold);

  return (
    <section className="page-enter space-y-5">
      {/* Host Identity Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <div className="flex items-center gap-3 min-w-0">
          {isLoading ? (
            <span className="skel h-5 w-64" />
          ) : (
            <>
              <span className={tel.live ? 'dot-healthy' : 'dot-danger'} />
              <h1 className="text-lg font-bold tracking-tight shrink-0">{node.id}</h1>
              <span className="text-xs ink-muted truncate">
                {tel.live
                  ? `${tel.os_pretty}  /  ${tel.cores} vCPU  /  ${Math.max(1, Math.round(tel.mem_total_mb / 1024))} GB  /  ${tel.uptime}`
                  : `${node.user}@${node.host}:${node.port} · Offline`}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => setLive((v) => !v)}
            className="btn-ghost px-2.5 py-1 text-xs inline-flex items-center gap-1.5 cursor-pointer"
          >
            {live ? <Pause size={11} /> : <Play size={11} />}
            <span className="mono text-[11px]">{live ? '3s Live' : 'Paused'}</span>
          </button>
          <button
            type="button"
            onClick={() => poll(false)}
            title="Refresh telemetry"
            className="btn-ghost p-1.5 cursor-pointer"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {/* Unified Interactive Hero Dashboard Card */}
      <div className="panel-card overflow-hidden">
        <div className="p-5 pb-3 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="h-4 leading-4 text-xs font-medium ink-muted">{heroTitle}</div>
              {isLoading ? (
                <div className="mt-1 space-y-1.5">
                  <span className="skel block h-9 w-28" />
                  <span className="skel block h-4 w-56" />
                </div>
              ) : (
                <>
                  <div
                    className={`mono h-9 leading-9 flex items-center text-3xl font-extrabold tracking-tight tabular-nums mt-0.5 ${
                      !tel.live ? 'text-danger' : anySpike ? 'accent' : ''
                    }`}
                  >
                    {heroBigValue}
                  </div>
                  <div className="mono h-4 leading-4 text-[11px] ink-muted mt-1 truncate tabular-nums">
                    {heroSubText}
                  </div>
                </>
              )}
            </div>

            <div className="mono h-6 flex items-center justify-end text-[11px] ink-muted text-right shrink-0">
              {hoverIdx !== null && paddedSamples[hoverIdx] ? (
                <span className="px-2 py-0.5 rounded bg-accent-soft font-semibold tabular-nums">
                  Snapshot · {paddedSamples[hoverIdx]!.timeLabel}
                </span>
              ) : (
                <span className="tabular-nums">{samples.length * 3}s window</span>
              )}
            </div>
          </div>

          {/* Interactive 60-Slot Time-Scrubbable SVG Chart */}
          {isLoading ? (
            <div className="skel block w-full h-44 rounded-lg" />
          ) : (
            <div className="relative select-none" onMouseLeave={() => setHoverIdx(null)}>
              <svg className="w-full h-44 block" viewBox={`0 0 ${svgW} ${svgH}`}>
                {[0, 25, 50, 75, 100].map((tick) => {
                  const y = padT + plotH - (tick / 100) * plotH;
                  const lbl =
                    activeMetric === 'network'
                      ? tick === 0
                        ? '0'
                        : tick === 50
                          ? fmtAxisRate(maxChartVal / 2)
                          : tick === 100
                            ? fmtAxisRate(maxChartVal)
                            : ''
                      : `${tick}`;
                  return (
                    <g key={tick}>
                      <line
                        x1={padL}
                        x2={svgW - padR}
                        y1={y}
                        y2={y}
                        stroke="var(--line)"
                        strokeDasharray={tick === 0 ? undefined : '2 3'}
                        strokeWidth="1"
                      />
                      {lbl && (
                        <text
                          x={padL - 6}
                          y={y + 3}
                          textAnchor="end"
                          fill="var(--ink-muted)"
                          fontSize="9.5"
                          fontFamily="ui-monospace, monospace"
                        >
                          {lbl}
                        </text>
                      )}
                    </g>
                  );
                })}

                {/* Vertical stem bars */}
                {chartValues.map((v, idx) => {
                  const x = padL + idx * colStep;
                  const cx = x + colStep / 2;
                  const barW = Math.max(2, colStep - 3);
                  const val = v ?? 0;
                  const h = v === null ? 0 : Math.max(2, (Math.min(val, maxChartVal) / maxChartVal) * plotH);
                  const y = padT + plotH - h;
                  const hot = v !== null && val >= warnThreshold;
                  const isHovered = hoverIdx === idx;
                  return (
                    <g key={idx}>
                      {v !== null && (
                        <rect
                          x={cx - barW / 2}
                          y={y}
                          width={barW}
                          height={h}
                          rx="1.2"
                          fill={hot ? 'var(--accent)' : 'var(--ink-muted)'}
                          fillOpacity={isHovered ? 0.85 : hot ? 0.45 : 0.22}
                        />
                      )}
                      {/* Invisible full-height hover hit target */}
                      <rect
                        x={x}
                        y={padT}
                        width={colStep}
                        height={plotH}
                        fill="transparent"
                        className={v !== null ? 'cursor-crosshair' : ''}
                        onMouseEnter={() => {
                          if (v !== null) setHoverIdx(idx);
                        }}
                      />
                    </g>
                  );
                })}

                {/* Top envelope curve */}
                {linePoints.length > 1 && (
                  <path
                    d={linePoints.join(' ')}
                    fill="none"
                    stroke={anySpike ? 'var(--accent)' : 'var(--ink)'}
                    strokeWidth="1.75"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                )}

                {/* Hovered crosshair */}
                {hoverIdx !== null && chartValues[hoverIdx] !== null && (() => {
                  const v = chartValues[hoverIdx]!;
                  const cx = padL + hoverIdx * colStep + colStep / 2;
                  const cy = padT + plotH - (Math.min(v, maxChartVal) / maxChartVal) * plotH;
                  return (
                    <g pointerEvents="none">
                      <line
                        x1={cx}
                        x2={cx}
                        y1={padT}
                        y2={padT + plotH}
                        stroke="var(--ink)"
                        strokeDasharray="2 2"
                        strokeWidth="1"
                      />
                      <circle cx={cx} cy={cy} r="4" fill="var(--accent)" stroke="var(--surface)" strokeWidth="1.5" />
                    </g>
                  );
                })()}
              </svg>
            </div>
          )}
        </div>

        {/* 4 Fixed-Position Metric Switchers (Zero Reorder, Zero Height Shift) */}
        <div className="grid grid-cols-2 sm:grid-cols-4 border-t hairline divide-x divide-[var(--line)]">
          {metricTabs.map((m) => {
            const isActive = activeMetric === m.key;
            return (
              <button
                key={m.key}
                type="button"
                aria-pressed={isActive}
                onClick={() => setActiveMetric(m.key)}
                className={`relative h-[74px] px-4 py-3 flex flex-col justify-between text-left transition-colors cursor-pointer ${
                  isActive ? 'bg-[var(--surface-alt)]' : 'hover:bg-[var(--surface-alt)]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="absolute inset-x-0 top-0 h-[2px] transition-opacity"
                  style={{
                    background: 'var(--accent)',
                    opacity: isActive ? 1 : 0,
                  }}
                />
                <div className="flex items-baseline justify-between gap-2 h-4">
                  <span className={`text-xs ${isActive ? 'font-semibold' : 'font-medium ink-soft'}`}>
                    {m.label}
                  </span>
                  {isLoading ? (
                    <span className="skel h-3.5 w-14" />
                  ) : (
                    <span className="mono text-xs font-bold tabular-nums truncate">{m.summary}</span>
                  )}
                </div>
                <div className="h-4 flex items-center w-full">
                  {isLoading ? (
                    <span className="skel block h-2 w-full" />
                  ) : m.key === 'network' ? (
                    <MiniLine values={samples.map((s) => s.netKbps)} active={isActive} />
                  ) : (
                    <SegmentedBar pct={m.pct ?? 0} warnAt={m.warn} />
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Bottom Grid: Time-Linked Processes (8 cols) + Ports & Daemons (4 cols) */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
        <div className="lg:col-span-8 panel-card flex flex-col">
          <div className="px-4 h-11 border-b hairline flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">Processes</span>
              {hoverIdx !== null && paddedSamples[hoverIdx] && (
                <span className="mono text-[11px] px-2 py-0.5 rounded bg-accent-soft font-semibold">
                  @ {paddedSamples[hoverIdx]!.timeLabel}
                </span>
              )}
            </div>
            <span className="mono text-[11px] ink-muted">
              {tel?.live ? `${tel.proc_count} total` : ''}
            </span>
          </div>

          <div className="divide-y divide-[var(--line)] text-xs">
            <div className="px-4 py-2 grid grid-cols-12 gap-2 text-[11px] font-medium ink-muted surface-alt">
              <div className="col-span-4">Process</div>
              <div className="col-span-2 mono">PID</div>
              <div className="col-span-4">CPU ↓</div>
              <div className="col-span-2 text-right">Memory</div>
            </div>

            {isLoading ? (
              skelRows.map((i) => (
                <div key={i} className="px-4 py-2.5 grid grid-cols-12 gap-2 items-center">
                  <div className="col-span-4">
                    <span className="skel h-3.5 w-28" />
                  </div>
                  <div className="col-span-2">
                    <span className="skel h-3.5 w-12" />
                  </div>
                  <div className="col-span-4">
                    <span className="skel h-2.5 w-full" />
                  </div>
                  <div className="col-span-2 text-right">
                    <span className="skel h-3.5 w-12 ml-auto" />
                  </div>
                </div>
              ))
            ) : displayedProcs.length === 0 ? (
              <div className="py-8 text-center ink-muted">{tel.error || 'No process data'}</div>
            ) : (
              displayedProcs.map((p) => {
                const cpuVal = parseFloat(p.cpu.replace('%', '')) || 0;
                const hot = cpuVal >= 25;
                const open = expandedPid === p.pid;
                const matchedDaemon = tel.daemons?.find((d) =>
                  d.name.toLowerCase().startsWith(p.cmd.toLowerCase().slice(0, 6)),
                );
                return (
                  <div
                    key={`${p.pid}-${p.cmd}`}
                    style={hot ? { background: 'var(--accent-soft)' } : undefined}
                  >
                    <button
                      type="button"
                      onClick={() => setExpandedPid(open ? null : p.pid)}
                      className="w-full px-4 py-2.5 grid grid-cols-12 gap-2 items-center text-left hover:bg-[var(--surface-alt)] transition-colors cursor-pointer"
                    >
                      <div className="col-span-4 font-semibold truncate flex items-center gap-1.5" title={p.cmd}>
                        <ChevronRight
                          size={12}
                          className={`ink-muted shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
                        />
                        <span className={hot ? 'accent font-bold truncate' : 'truncate'}>{p.cmd}</span>
                      </div>
                      <div className="col-span-2 mono ink-muted">{p.pid}</div>
                      <div className="col-span-4 flex items-center gap-2.5">
                        <div className="flex-1 h-1.5 rounded-full overflow-hidden" style={{ background: 'var(--line)' }}>
                          <div
                            className="h-full rounded-full transition-all duration-300"
                            style={{
                              width: `${Math.min(100, Math.max(2, cpuVal))}%`,
                              background: hot ? 'var(--accent)' : 'var(--ink-soft)',
                            }}
                          />
                        </div>
                        <span className={`mono w-11 text-right ${hot ? 'accent font-bold' : 'ink-soft'}`}>
                          {p.cpu}
                        </span>
                      </div>
                      <div className="col-span-2 mono text-right ink-soft">{p.rss_mb}</div>
                    </button>

                    <div className="koma-collapse" data-open={open}>
                      <div className="koma-collapse-inner">
                        <div className="px-8 h-11 surface-alt border-t hairline flex items-center justify-between gap-3 mono text-[11px]">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-24 shrink-0">
                              <MiniLine
                                values={samples.map((s) => {
                                  const hit = s.processes.find((x) => x.pid === p.pid);
                                  return hit ? parseFloat(hit.cpu.replace('%', '')) || 0 : 0;
                                })}
                                active
                              />
                            </div>
                            <span className="ink-soft truncate">
                              PID <b>{p.pid}</b> · RSS <b>{p.rss_mb}</b>
                              {matchedDaemon && (
                                <span className="ml-2 text-ok">● {matchedDaemon.name}</span>
                              )}
                            </span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              onClick={() => onSwitchTab('services')}
                              className="btn-ghost px-2 py-0.5 text-[10px] cursor-pointer"
                            >
                              Services →
                            </button>
                            <button
                              type="button"
                              onClick={() => onSwitchTab('shell')}
                              className="btn-ghost px-2 py-0.5 text-[10px] cursor-pointer"
                            >
                              Terminal →
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Side Column: Listening Ports + Active Daemons */}
        <div className="lg:col-span-4 space-y-4">
          <div className="panel-card flex flex-col">
            <div className="px-4 py-2.5 border-b hairline flex items-center justify-between">
              <span className="text-xs font-semibold">Listening Ports</span>
              <button
                type="button"
                onClick={() => onOpenGuard('firewall')}
                className="text-[11px] ink-muted hover:ink cursor-pointer"
              >
                Firewall →
              </button>
            </div>
            <div className="divide-y divide-[var(--line)] mono text-xs px-4 max-h-44 overflow-y-auto">
              {isLoading ? (
                [0, 1, 2].map((i) => (
                  <div key={i} className="py-2 flex justify-between">
                    <span className="skel h-3.5 w-28" />
                    <span className="skel h-3.5 w-14" />
                  </div>
                ))
              ) : !tel.ports?.length ? (
                <div className="py-5 text-center ink-muted">—</div>
              ) : (
                tel.ports.map((pt, idx) => {
                  const scope = classifyPortScope(pt);
                  return (
                    <div key={`${pt}-${idx}`} className="py-2 flex justify-between items-center gap-2">
                      <span className="font-medium truncate" title={pt}>
                        {pt}
                      </span>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                          scope === 'Public'
                            ? 'bg-accent-soft font-semibold'
                            : 'ink-muted'
                        }`}
                      >
                        {scope}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className="panel-card flex flex-col">
            <div className="px-4 py-2.5 border-b hairline flex items-center justify-between">
              <span className="text-xs font-semibold">Daemons</span>
              <button
                type="button"
                onClick={() => onSwitchTab('services')}
                className="text-[11px] ink-muted hover:ink cursor-pointer"
              >
                All units →
              </button>
            </div>
            <div className="divide-y divide-[var(--line)] text-xs px-4 max-h-44 overflow-y-auto">
              {isLoading ? (
                [0, 1, 2].map((i) => (
                  <div key={i} className="py-2 flex justify-between">
                    <span className="skel h-3.5 w-28" />
                    <span className="skel h-4 w-14" />
                  </div>
                ))
              ) : !tel.daemons?.length ? (
                <div className="py-5 text-center ink-muted">—</div>
              ) : (
                tel.daemons.map((d) => (
                  <div key={d.name} className="py-2 flex items-center justify-between gap-2 group">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="dot-healthy shrink-0" />
                      <span className="mono text-[11px] font-medium truncate" title={d.name}>
                        {d.name.replace(/\.service$/, '')}
                      </span>
                    </div>
                    <button
                      type="button"
                      disabled={busyDaemon === d.name}
                      onClick={() => reloadOrRestartDaemon(d.name)}
                      className="btn-ghost px-2 py-0.5 text-[10px] opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity shrink-0 cursor-pointer disabled:opacity-50"
                    >
                      {busyDaemon === d.name ? '…' : 'Reload'}
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
