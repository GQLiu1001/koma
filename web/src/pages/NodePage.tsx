import { useEffect, useMemo, useRef, useState } from 'react';
import { Lock, ChevronRight, Pause, Play, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import type { GuardTab } from '../modals/GuardModal';
import {
  nodeHealthKey,
  nodeSignature,
  nodeTargetFingerprint,
  type DaemonRow,
  type NodeItem,
  type NodeReachability,
  type NodeTelemetry,
  type ProcRow,
  type TabId,
} from '../types/koma';

interface NodePageProps {
  booting?: boolean;
  node: NodeItem | null;
  onReportNodeHealth?: (id: string, state: NodeReachability) => void;
  onOpenAddNode: () => void;
  onOpenGuard: (tab: GuardTab) => void;
  onSwitchTab: (tab: TabId) => void;
  toast: (msg: string) => void;
}

type MetricKey = 'cpu' | 'memory' | 'network' | 'disk';

interface TelemetrySample {
  id: number;
  tsMs: number;
  timeLabel: string;
  cpu: number;
  cpuUsr: number;
  cpuSys: number;
  cpuIow: number;
  loadAvg: string;
  memPct: number;
  memUsedMb: number;
  memTotalMb: number;
  memCacheMb: number;
  netKbps: number;
  rxKbps: number;
  txKbps: number;
  tcpCount: number;
  diskPct: number;
  diskDev: string;
  diskUsed: string;
  diskTotal: string;
  diskInodes: string;
  procCount: number;
  processes: ProcRow[];
}

interface NodeCacheEntry {
  tel: NodeTelemetry;
  samples: TelemetrySample[];
  lastNet: { sig: string; ts: number; rx: number; tx: number } | null;
}

const MAX_SAMPLES = 60;
let nextSampleSeq = 1;
const nodeCache = new Map<string, NodeCacheEntry>();

export function clearNodeCache() {
  nodeCache.clear();
}

const PROCESS_DAEMON_CANDIDATES: Record<string, string[]> = {
  sshd: ['sshd.service', 'ssh.service'],
  'sshd-session': ['sshd.service', 'ssh.service'],
  caddy: ['caddy.service'],
  nginx: ['nginx.service'],
  'fail2ban-server': ['fail2ban.service'],
  fail2ban: ['fail2ban.service'],
  dockerd: ['docker.service'],
  podman: ['podman.service'],
  chronyd: ['chrony.service', 'chronyd.service'],
  'systemd-journal': ['systemd-journald.service'],
  'systemd-timesyn': ['systemd-timesyncd.service'],
  cron: ['cron.service', 'crond.service'],
  crond: ['crond.service', 'cron.service'],
  ufw: ['ufw.service'],
};

function matchDaemonForProcess(cmd: string, daemons: DaemonRow[] | undefined): DaemonRow | undefined {
  if (!daemons?.length) return undefined;
  const base = (cmd.split('/').pop() || cmd).trim().toLowerCase();
  if (!base || base === 'systemd') return undefined;
  const mapped = PROCESS_DAEMON_CANDIDATES[base];
  if (mapped) {
    const hit = daemons.find((d) => mapped.includes(d.name.toLowerCase()));
    if (hit) return hit;
  }
  return daemons.find((d) => d.name.toLowerCase().replace(/\.service$/, '') === base);
}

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

function MiniLine({ values, active }: { values: (number | null)[]; active?: boolean }) {
  const pts = values.length < 2 ? [0, 0] : values.slice(-28);
  const numeric = pts.filter((v): v is number => v !== null);
  const hi = Math.max(64, ...numeric, 1);
  const w = 160;
  const h = 16;
  const step = w / Math.max(1, pts.length - 1);
  const segments: string[] = [];
  let moveNext = true;
  pts.forEach((v, i) => {
    if (v === null) {
      moveNext = true;
      return;
    }
    const x = (i * step).toFixed(1);
    const y = (h - 2 - (Math.min(v, hi) / hi) * (h - 4)).toFixed(1);
    segments.push(`${moveNext ? 'M' : 'L'}${x},${y}`);
    moveNext = false;
  });
  const d = segments.join(' ');
  return (
    <svg className="w-full h-4 block" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      {d && (
        <path
          d={d}
          fill="none"
          stroke={active ? 'var(--ink)' : 'var(--ink-soft)'}
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

export function NodePage({
  booting = false,
  node,
  onReportNodeHealth,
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
  const [hoverSampleId, setHoverSampleId] = useState<number | null>(null);
  const [pinnedSample, setPinnedSample] = useState<TelemetrySample | null>(null);
  const [expandedPid, setExpandedPid] = useState<string | null>(null);
  const [live, setLive] = useState(true);
  const [busyDaemon, setBusyDaemon] = useState<string | null>(null);
  const [armedRestartDaemon, setArmedRestartDaemon] = useState<string | null>(null);

  const lastNetRef = useRef<{ sig: string; ts: number; rx: number; tx: number } | null>(
    initial?.lastNet ?? null,
  );
  const inFlightSigsRef = useRef<Set<string>>(new Set());
  const failStreakRef = useRef(0);
  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;
  const frozenOrderRef = useRef<string[]>([]);

  if (boundSig !== sig) {
    setBoundSig(sig);
    setTel(initial?.tel ?? null);
    setSamples(initial?.samples ?? []);
    setHoverSampleId(null);
    setPinnedSample(null);
    setExpandedPid(null);
    setArmedRestartDaemon(null);
    frozenOrderRef.current = [];
  }

  const poll = async (silent = false) => {
    if (!node || !sig || inFlightSigsRef.current.has(sig)) return;
    const reqNode = node;
    const reqNodeId = reqNode.id;
    const reqHealthKey = nodeHealthKey(reqNode);
    const reqSig = sig;
    inFlightSigsRef.current.add(reqSig);
    try {
      const now = Date.now();
      const t = await api.telemetry(reqNodeId);
      if (activeSigRef.current !== reqSig) return;
      failStreakRef.current = 0;
      setTel(t);
      onReportNodeHealth?.(reqHealthKey, t.live ? 'healthy' : 'offline');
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
          id: nextSampleSeq++,
          tsMs: now,
          timeLabel: nowTimeLabel(),
          cpu: Math.round(t.cpu_pct * 10) / 10,
          cpuUsr: t.cpu_usr,
          cpuSys: t.cpu_sys,
          cpuIow: t.cpu_iow,
          loadAvg: t.load_avg,
          memPct,
          memUsedMb: t.mem_used_mb,
          memTotalMb: t.mem_total_mb,
          memCacheMb: t.mem_cache_mb,
          netKbps: rx + tx,
          rxKbps: rx,
          txKbps: tx,
          tcpCount: t.tcp_count,
          diskPct: t.disk_pct,
          diskDev: t.disk_dev,
          diskUsed: t.disk_used,
          diskTotal: t.disk_total,
          diskInodes: t.disk_inodes,
          procCount: t.proc_count,
          processes: t.processes || [],
        };

        setSamples((prevList) => {
          const next = [...prevList, snap].slice(-MAX_SAMPLES);
          nodeCache.set(reqSig, { tel: t, samples: next, lastNet: nextLastNet });
          return next;
        });
      } else {
        // P1-01: Always persist offline telemetry into nodeCache so revisiting NodePage never restores stale healthy state
        const prevCache = nodeCache.get(reqSig);
        nodeCache.set(reqSig, {
          tel: t,
          samples: prevCache?.samples ?? [],
          lastNet: prevCache?.lastNet ?? null,
        });
      }
    } catch (err) {
      if (activeSigRef.current !== reqSig) return;
      failStreakRef.current += 1;
      if (!silent || failStreakRef.current >= 2) {
        onReportNodeHealth?.(reqHealthKey, 'offline');
        setTel((prev) => {
          const offlineTel: NodeTelemetry = prev
            ? { ...prev, live: false, error: `Telemetry request failed (${String(err)})` }
            : {
                node_id: reqNodeId,
                live: false,
                os_pretty: 'OFFLINE',
                cores: 0,
                load_avg: '—',
                cpu_pct: 0,
                cpu_usr: 0,
                cpu_sys: 0,
                cpu_iow: 0,
                mem_used_mb: 0,
                mem_total_mb: 0,
                mem_cache_mb: 0,
                net_rx_bytes: 0,
                net_tx_bytes: 0,
                disk_pct: 0,
                disk_dev: '—',
                disk_used: '0',
                disk_total: '0',
                disk_inodes: '—',
                proc_count: 0,
                tcp_count: 0,
                uptime: 'OFFLINE',
                processes: [],
                ports: [],
                daemons: [],
                error: String(err),
              };
          const prevCache = nodeCache.get(reqSig);
          nodeCache.set(reqSig, {
            tel: offlineTel,
            samples: prevCache?.samples ?? [],
            lastNet: prevCache?.lastNet ?? null,
          });
          return offlineTel;
        });
      }
      if (!silent) toast('Telemetry refresh failed');
    } finally {
      inFlightSigsRef.current.delete(reqSig);
    }
  };

  useEffect(() => {
    inFlightSigsRef.current.delete(sig);
    failStreakRef.current = 0;
    setHoverSampleId(null);
    setPinnedSample(null);
    setExpandedPid(null);
    setArmedRestartDaemon(null);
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
      onReportNodeHealth?.(nodeHealthKey(node), cached.tel.live ? 'healthy' : 'offline');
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

  const controlDaemon = async (unit: string, mode: 'reload' | 'restart') => {
    if (!node || busyDaemon) return;
    if (mode === 'restart' && armedRestartDaemon !== unit) {
      setArmedRestartDaemon(unit);
      return;
    }
    setArmedRestartDaemon(null);
    if (!unit || /[\s\0]/.test(unit)) return;
    const quoted = `'${unit.replace(/'/g, `'\\''`)}'`;
    setBusyDaemon(unit);
    try {
      const cmd =
        mode === 'reload'
          ? `if [ "$(systemctl show -p CanReload --value ${quoted} 2>/dev/null)" = "yes" ]; then systemctl reload ${quoted} && echo "ACTION:Reloaded"; else echo "ERR_NO_RELOAD" >&2; exit 3; fi`
          : `systemctl restart ${quoted} && echo "ACTION:Restarted"`;
      const res = await api.exec(node.id, cmd, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        toast(`${mode === 'reload' ? 'Reloaded' : 'Restarted'} ${unit}`);
      } else if (res.stderr.includes('ERR_NO_RELOAD')) {
        toast(`${unit} does not support live reload — click Restart if needed`);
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

  // P2-01: Hold full TelemetrySample snapshot in pinnedSample so historical lock never expires when 60 samples scroll past!
  const activePinnedSample = pinnedSample;
  const activeHoverSample = useMemo(
    () => (hoverSampleId !== null ? samples.find((s) => s.id === hoverSampleId) ?? null : null),
    [samples, hoverSampleId],
  );
  const windowDurationSec = useMemo(() => {
    if (samples.length >= 2) {
      return Math.max(3, Math.round((samples[samples.length - 1].tsMs - samples[0].tsMs) / 1000));
    }
    return samples.length === 1 ? 3 : 0;
  }, [samples]);

  const inspectedSample: TelemetrySample | null =
    activeHoverSample ?? activePinnedSample ?? samples[samples.length - 1] ?? null;
  const isInspectingHistory = Boolean(activeHoverSample || activePinnedSample);

  const rawProcs = inspectedSample?.processes ?? tel?.processes ?? [];

  // Freeze process row order while a row is expanded so 3s telemetry polling updates bars in place without jumping rows
  // MUST sit above early empty-state return so React hook count never varies across renders!
  const displayedProcs = useMemo(() => {
    if (!expandedPid || isInspectingHistory) {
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
  }, [rawProcs, expandedPid, isInspectingHistory]);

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
      const ld = inspectedSample?.loadAvg ?? tel.load_avg;
      return `usr ${u}% · sys ${s}% · iowait ${w}% · load ${ld}`;
    }
    if (activeMetric === 'memory') {
      const cacheMb = inspectedSample?.memCacheMb ?? tel.mem_cache_mb;
      return `${memPct}% utilized · page cache ${cacheMb} MB`;
    }
    if (activeMetric === 'network') {
      const sockets = inspectedSample?.tcpCount ?? tel.tcp_count;
      return `↓ ${fmtRate(inspectedSample?.rxKbps ?? 0)}   ↑ ${fmtRate(inspectedSample?.txKbps ?? 0)} · ${sockets} TCP sockets`;
    }
    const dev = inspectedSample?.diskDev ?? tel.disk_dev;
    const dUsed = inspectedSample?.diskUsed ?? tel.disk_used;
    const dTot = inspectedSample?.diskTotal ?? tel.disk_total;
    const dIno = inspectedSample?.diskInodes ?? tel.disk_inodes;
    return `${dev} · ${dUsed} / ${dTot} · inodes ${dIno}`;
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

  const inspectedMetricVal = (() => {
    if (!tel?.live) return 0;
    if (activeMetric === 'cpu') return inspectedSample?.cpu ?? tel.cpu_pct;
    if (activeMetric === 'memory') return memPct;
    if (activeMetric === 'disk') return inspectedSample?.diskPct ?? tel.disk_pct;
    return inspectedSample?.netKbps ?? 0;
  })();
  const currentValueHot = tel?.live && inspectedMetricVal >= warnThreshold;
  const inspectedSlotIdx = inspectedSample
    ? paddedSamples.findIndex((s) => s?.id === inspectedSample.id)
    : -1;

  return (
    <section className="page-enter md:flex-1 md:min-h-0 md:flex md:flex-col gap-3.5 space-y-4 md:space-y-0">
      {/* Host Identity Header */}
      <div className="shrink-0 flex flex-wrap items-center justify-between gap-4 border-b hairline pb-2.5 min-h-[40px]">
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
      <div className="shrink-0 panel-card overflow-hidden">
        <div className="px-5 pt-4 pb-2.5 space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="h-4 leading-4 text-xs font-medium ink-muted">{heroTitle}</div>
              {isLoading ? (
                <div className="mt-1 space-y-1.5">
                  <span className="skel block h-8 w-28" />
                  <span className="skel block h-4 w-56" />
                </div>
              ) : (
                <>
                  <div
                    className={`mono h-8 leading-8 flex items-center text-2xl sm:text-[28px] font-extrabold tracking-tight tabular-nums mt-0.5 ${
                      !tel.live ? 'text-danger' : currentValueHot ? 'accent' : ''
                    }`}
                  >
                    {heroBigValue}
                  </div>
                  <div className="mono h-4 leading-4 text-[11px] ink-muted mt-0.5 truncate tabular-nums">
                    {heroSubText}
                  </div>
                </>
              )}
            </div>

            <div className="mono h-6 flex items-center justify-end text-[11px] ink-muted text-right shrink-0">
              {activePinnedSample && !activeHoverSample ? (
                <button
                  type="button"
                  onClick={() => setPinnedSample(null)}
                  title="Click to unlock timestamp and return to live stream"
                  className="px-2 py-0.5 rounded bg-accent-soft font-semibold tabular-nums inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Lock size={10} />
                  <span>Pinned · {activePinnedSample.timeLabel} ×</span>
                </button>
              ) : activeHoverSample ? (
                <span className="px-2 py-0.5 rounded surface-alt border hairline font-semibold tabular-nums">
                  Preview · {activeHoverSample.timeLabel} (click to pin)
                </span>
              ) : (
                <span className="tabular-nums">
                  {windowDurationSec > 0 ? `${windowDurationSec}s window` : 'Live stream'}
                </span>
              )}
            </div>
          </div>

          {/* Interactive 60-Slot Time-Scrubbable & Click-to-Pin SVG Chart */}
          {isLoading ? (
            <div className="skel block w-full h-32 xl:h-36 rounded-lg" />
          ) : (
            <div className="relative select-none" onMouseLeave={() => setHoverSampleId(null)}>
              <svg className="w-full h-32 xl:h-36 block" viewBox={`0 0 ${svgW} ${svgH}`}>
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
                  const slotSample = paddedSamples[idx];
                  const x = padL + idx * colStep;
                  const cx = x + colStep / 2;
                  const barW = Math.max(2, colStep - 3);
                  const val = v ?? 0;
                  const h = v === null ? 0 : Math.max(2, (Math.min(val, maxChartVal) / maxChartVal) * plotH);
                  const y = padT + plotH - h;
                  const hot = v !== null && val >= warnThreshold;
                  const isFocused = Boolean(
                    slotSample &&
                      (slotSample.id === activeHoverSample?.id || slotSample.id === activePinnedSample?.id),
                  );
                  return (
                    <g key={slotSample ? `s-${slotSample.id}` : `pad-${idx}`}>
                      {v !== null && (
                        <rect
                          x={cx - barW / 2}
                          y={y}
                          width={barW}
                          height={h}
                          rx="1.2"
                          fill={hot || isFocused ? 'var(--accent)' : 'var(--ink-muted)'}
                          fillOpacity={isFocused ? 0.9 : hot ? 0.5 : 0.22}
                        />
                      )}
                      {/* Invisible full-height hover & click-to-pin hit target */}
                      <rect
                        x={x}
                        y={padT}
                        width={colStep}
                        height={plotH}
                        fill="transparent"
                        className={slotSample ? 'cursor-pointer' : ''}
                        onMouseEnter={() => {
                          if (slotSample) setHoverSampleId(slotSample.id);
                        }}
                        onClick={() => {
                          if (!slotSample) return;
                          setPinnedSample((prev) => (prev?.id === slotSample.id ? null : slotSample));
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
                    stroke={currentValueHot ? 'var(--accent)' : 'var(--ink)'}
                    strokeWidth="1.75"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                )}

                {/* Hovered or pinned crosshair */}
                {isInspectingHistory && inspectedSlotIdx >= 0 && chartValues[inspectedSlotIdx] !== null && (() => {
                  const v = chartValues[inspectedSlotIdx]!;
                  const cx = padL + inspectedSlotIdx * colStep + colStep / 2;
                  const cy = padT + plotH - (Math.min(v, maxChartVal) / maxChartVal) * plotH;
                  return (
                    <g pointerEvents="none">
                      <line
                        x1={cx}
                        x2={cx}
                        y1={padT}
                        y2={padT + plotH}
                        stroke={activePinnedSample ? 'var(--accent)' : 'var(--ink)'}
                        strokeDasharray={activePinnedSample ? undefined : '2 2'}
                        strokeWidth={activePinnedSample ? '1.4' : '1'}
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
                className={`relative h-[64px] px-4 py-2.5 flex flex-col justify-between text-left transition-colors cursor-pointer ${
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

      {/* Bottom Grid: Viewport-Fitted Time-Linked Processes (8 cols) + Ports & Daemons (4 cols) */}
      <div className="md:flex-1 md:min-h-0 grid grid-cols-1 md:grid-cols-12 md:grid-rows-1 gap-4">
        <div className="md:col-span-8 panel-card flex flex-col min-h-0">
          <div className="shrink-0 px-4 h-10 border-b hairline flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">Processes</span>
              {isInspectingHistory && inspectedSample && (
                <span className="mono text-[11px] px-2 py-0.5 rounded bg-accent-soft font-semibold">
                  @ {inspectedSample.timeLabel}
                </span>
              )}
            </div>
            <span className="mono text-[11px] ink-muted">
              {tel?.live
                ? `Top ${displayedProcs.length} · ${inspectedSample?.procCount ?? tel.proc_count} total`
                : ''}
            </span>
          </div>

          <div className="shrink-0 px-4 py-2 grid grid-cols-12 gap-2 text-[11px] font-medium ink-muted surface-alt border-b hairline">
            <div className="col-span-4">Process</div>
            <div className="col-span-2 mono">PID</div>
            <div className="col-span-4">CPU ↓</div>
            <div className="col-span-2 text-right">Memory</div>
          </div>

          <div className="flex-1 min-h-0 divide-y divide-[var(--line)] overflow-y-auto text-xs">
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
                const matchedDaemon = matchDaemonForProcess(p.cmd, tel.daemons);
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
                                  return hit ? parseFloat(hit.cpu.replace('%', '')) || 0 : null;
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

        {/* Side Column: Listening Ports + Active Daemons (evenly filling right column height) */}
        <div className="md:col-span-4 flex flex-col gap-3.5 min-h-0">
          <div className="flex-1 min-h-0 panel-card flex flex-col">
            <div className="shrink-0 px-4 py-2 border-b hairline flex items-center justify-between">
              <span className="text-xs font-semibold">Listening Ports</span>
              <button
                type="button"
                onClick={() => onOpenGuard('firewall')}
                className="text-[11px] ink-muted hover:ink cursor-pointer"
              >
                Firewall →
              </button>
            </div>
            <div className="flex-1 min-h-0 divide-y divide-[var(--line)] mono text-xs px-4 overflow-y-auto">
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

          <div className="flex-1 min-h-0 panel-card flex flex-col">
            <div className="shrink-0 px-4 py-2 border-b hairline flex items-center justify-between">
              <span className="text-xs font-semibold">Daemons</span>
              <button
                type="button"
                onClick={() => onSwitchTab('services')}
                className="text-[11px] ink-muted hover:ink cursor-pointer"
              >
                All units →
              </button>
            </div>
            <div className="flex-1 min-h-0 divide-y divide-[var(--line)] text-xs px-4 overflow-y-auto">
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
                tel.daemons.map((d) => {
                  const armed = armedRestartDaemon === d.name;
                  return (
                    <div key={d.name} className="py-2 flex items-center justify-between gap-2 group">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`${
                            d.status === 'ACTIVATING' ? 'dot-warn' : 'dot-healthy'
                          } shrink-0`}
                        />
                        <span className="mono text-[11px] font-medium truncate" title={d.name}>
                          {d.name.replace(/\.service$/, '')}
                        </span>
                      </div>
                      <div
                        className={`flex items-center gap-1 shrink-0 transition-opacity ${
                          armed || busyDaemon === d.name
                            ? 'opacity-100'
                            : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                        }`}
                      >
                        <button
                          type="button"
                          disabled={busyDaemon === d.name}
                          onClick={() => controlDaemon(d.name, 'reload')}
                          className="btn-ghost px-1.5 py-0.5 text-[10px] cursor-pointer disabled:opacity-50"
                        >
                          {busyDaemon === d.name ? '…' : 'Reload'}
                        </button>
                        <button
                          type="button"
                          disabled={busyDaemon === d.name}
                          onClick={() => controlDaemon(d.name, 'restart')}
                          onBlur={() => {
                            if (armed) setArmedRestartDaemon(null);
                          }}
                          className={`${
                            armed ? 'btn-danger' : 'btn-ghost'
                          } px-1.5 py-0.5 text-[10px] cursor-pointer disabled:opacity-50`}
                        >
                          {armed ? 'Restart?' : 'Restart'}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
