import { useRef, useState } from 'react';
import { ChevronDown, Moon, Pencil, Plus, Search, Shield, Sparkles, Sun, Zap } from 'lucide-react';
import { api } from '../api/client';
import { useRunningTasks, type BgTaskState } from '../api/tasks';
import { nodeHealthKey, type NodeItem, type NodeReachability, type TabId } from '../types/koma';
import { PortalDropdown } from './PortalDropdown';

interface HeaderProps {
  booting: boolean;
  obsidian: boolean;
  nodes: NodeItem[];
  currentNodeId: string;
  nodeHealth: Record<string, NodeReachability>;
  onReportNodeHealth: (healthKey: string, state: NodeReachability) => void;
  version: string;
  pendingApprovals: number;
  onSelectNode: (id: string) => void;
  onSelectTab: (tab: TabId) => void;
  onJumpTask?: (task: BgTaskState) => void;
  onEditNode: (node: NodeItem) => void;
  onRemoveNode: (id: string) => void;
  onOpenAddNode: () => void;
  onOpenPalette: () => void;
  onOpenAi: () => void;
  onOpenGuard: () => void;
  onToggleTheme: () => void;
  toast: (msg: string) => void;
}

function reachabilityDotClass(status: NodeReachability | undefined): string {
  if (status === 'healthy') return 'dot-healthy';
  if (status === 'offline') return 'dot-error';
  return 'dot-off';
}

export function Header({
  booting,
  obsidian,
  nodes,
  currentNodeId,
  nodeHealth,
  onReportNodeHealth,
  pendingApprovals,
  onSelectNode,
  onSelectTab,
  onJumpTask,
  onEditNode,
  onRemoveNode,
  onOpenAddNode,
  onOpenPalette,
  onOpenAi,
  onOpenGuard,
  onToggleTheme,
  toast,
}: HeaderProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDel, setConfirmDel] = useState<string | null>(null);
  const [pingMap, setPingMap] = useState<Record<string, string>>({});
  const runningTasks = useRunningTasks();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cur = nodes.find((n) => n.id === currentNodeId) || null;
  const curHealth: NodeReachability | undefined = cur ? nodeHealth[nodeHealthKey(cur)] : undefined;

  const pingNode = async (n: NodeItem) => {
    const hKey = nodeHealthKey(n);
    setPingMap((m) => ({ ...m, [hKey]: '…' }));
    try {
      const res = await api.testNode(n.id);
      if (res.ok) {
        setPingMap((m) => ({ ...m, [hKey]: `${res.latency_ms}ms` }));
        onReportNodeHealth(hKey, 'healthy');
      } else {
        setPingMap((m) => ({ ...m, [hKey]: 'Failed' }));
        onReportNodeHealth(hKey, 'offline');
        toast(`SSH unreachable: ${res.error || n.id}`);
      }
    } catch {
      setPingMap((m) => ({ ...m, [hKey]: 'Failed' }));
      onReportNodeHealth(hKey, 'offline');
      toast(`SSH unreachable: ${n.id}`);
    }
  };

  return (
    <header className="relative surface border-b hairline h-13 px-4 sm:px-5 py-2 flex items-center justify-between shrink-0 z-20">
      <div className="flex items-center gap-3.5 min-w-0">
        <div className="flex items-center gap-2.5 shrink-0">
          <img
            src="/favicon.png"
            alt="KOMA"
            draggable={false}
            className="w-7 h-7 select-none shrink-0"
          />
          <div className="mono text-sm font-extrabold tracking-[0.2em]">KOMA</div>
        </div>

        <span className="h-4 w-px bg-[var(--line)] hidden sm:inline-block" />

        <div className="flex items-center gap-1.5 text-xs min-w-0">
          <button
            ref={triggerRef}
            type="button"
            onClick={() => {
              setConfirmDel(null);
              setMenuOpen((v) => !v);
            }}
            className="w-60 flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border hairline surface hover:bg-[var(--surface-alt)] cursor-pointer transition-colors"
          >
            {booting ? (
              <span className="flex items-center gap-2 flex-1 min-w-0 py-0.5">
                <span className="skel h-2 w-2 rounded-full shrink-0" />
                <span className="skel h-3.5 w-36" />
              </span>
            ) : (
              <span className="flex items-center gap-2 min-w-0">
                <span className={`${cur ? reachabilityDotClass(curHealth) : 'dot-off'} shrink-0`} />
                <span className="font-semibold truncate" title={cur ? `${cur.id} (${cur.user}@${cur.host}:${cur.port})` : 'No host'}>
                  {cur ? cur.id : 'No host'}
                </span>
                {cur && <span className="mono text-[11px] ink-muted truncate">{cur.host}</span>}
              </span>
            )}
            <ChevronDown size={13} className="shrink-0 ink-muted" />
          </button>

          <PortalDropdown
            open={menuOpen}
            onClose={() => {
              setConfirmDel(null);
              setMenuOpen(false);
            }}
            triggerRef={triggerRef}
            minWidth={320}
          >
            {nodes.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs ink-muted">No SSH hosts configured</div>
            ) : (
              nodes.map((n) => {
                const active = n.id === currentNodeId;
                const hKey = nodeHealthKey(n);
                const txt = `${n.user}@${n.host}:${n.port}`;
                const armed = confirmDel === n.id;
                const ping = pingMap[hKey];
                return (
                  <div
                    key={n.id}
                    className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 text-xs ${
                      active ? 'surface-alt font-semibold border hairline' : 'hover:bg-[var(--surface-alt)] ink-soft'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setConfirmDel(null);
                        setMenuOpen(false);
                        onSelectNode(n.id);
                      }}
                      className="flex-1 text-left min-w-0 cursor-pointer"
                    >
                      <div className="flex items-center gap-2">
                        <span className={`${reachabilityDotClass(nodeHealth[hKey])} shrink-0`} />
                        <span className="font-semibold truncate" title={n.id}>
                          {n.id}
                        </span>
                        {active && (
                          <span className="text-[10px] px-1.5 py-0.2 rounded border hairline ink-muted">Current</span>
                        )}
                      </div>
                      <div className="mono text-[11px] ink-muted pl-4 mt-0.5 truncate" title={`${txt} · ${n.key_path}`}>
                        {txt}
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0 mono">
                      <button
                        type="button"
                        title="Measure SSH latency"
                        onClick={(e) => {
                          e.stopPropagation();
                          pingNode(n);
                        }}
                        className="btn-ghost px-1.5 py-0.5 text-[10px] inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Zap size={10} className={ping && ping.endsWith('ms') ? 'text-ok' : ''} />
                        <span>{ping || 'Ping'}</span>
                      </button>
                      <button
                        type="button"
                        title="Edit host"
                        onClick={(e) => {
                          e.stopPropagation();
                          setMenuOpen(false);
                          onEditNode(n);
                        }}
                        className="btn-ghost p-1 cursor-pointer"
                      >
                        <Pencil size={11} />
                      </button>
                      {armed ? (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDel(null);
                            setMenuOpen(false);
                            onRemoveNode(n.id);
                          }}
                          className="btn-danger px-1.5 py-0.5 text-[10px] cursor-pointer"
                        >
                          Remove?
                        </button>
                      ) : (
                        <button
                          type="button"
                          title="Remove host"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDel(n.id);
                          }}
                          className="btn-ghost px-1.5 py-0.5 text-[10px] ink-muted hover:ink cursor-pointer"
                        >
                          ×
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </PortalDropdown>

          <button
            type="button"
            onClick={onOpenAddNode}
            title="Add SSH host"
            className="btn-ghost px-2.5 py-1.5 text-xs inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            <Plus size={13} />
            <span>Node</span>
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {runningTasks.length > 0 && (
          <button
            type="button"
            onClick={() => {
              const t = runningTasks[0];
              if (onJumpTask) {
                onJumpTask(t);
                return;
              }
              if (t.nodeId && nodes.some((n) => n.id === t.nodeId)) {
                onSelectNode(t.nodeId);
              }
              onSelectTab(t.tab);
            }}
            title={`Jump to ${runningTasks[0].label}${runningTasks[0].nodeId ? ` on ${runningTasks[0].nodeId}` : ''}`}
            className="btn-accent px-2.5 py-1 text-[11px] mono cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <span className="inline-block w-2 h-2 rounded-full bg-white animate-pulse" />
            <span>
              {runningTasks[0].nodeId &&
              runningTasks[0].nodeId !== currentNodeId &&
              !runningTasks[0].label.includes(runningTasks[0].nodeId)
                ? `${runningTasks[0].nodeId} · ${runningTasks[0].label}`
                : runningTasks[0].label}
            </span>
            <span className="opacity-85">{runningTasks[0].elapsedSec}s</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenPalette}
          title="Command Palette (⌘K)"
          className="btn-ghost px-2.5 py-1.5 text-xs ink-muted hover:ink cursor-pointer hidden sm:inline-flex items-center gap-3 w-36 justify-between"
        >
          <span className="inline-flex items-center gap-1.5">
            <Search size={12} />
            <span>Search…</span>
          </span>
          <span className="mono text-[10px]">⌘K</span>
        </button>

        <button
          type="button"
          onClick={onOpenAi}
          className={`${
            pendingApprovals > 0 ? 'btn-accent' : 'btn-ghost'
          } px-2.5 py-1.5 text-xs cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap`}
        >
          <Sparkles size={12} />
          <span>{pendingApprovals > 0 ? `AI · ${pendingApprovals}` : 'AI'}</span>
        </button>

        <button
          type="button"
          onClick={onOpenGuard}
          className="btn-ghost px-2.5 py-1.5 text-xs cursor-pointer inline-flex items-center gap-1.5"
        >
          <Shield size={12} />
          <span>Guard</span>
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          title={obsidian ? 'Switch to light theme' : 'Switch to dark theme'}
          className="btn-ghost w-8 h-8 cursor-pointer inline-flex items-center justify-center"
        >
          {obsidian ? <Sun size={13} /> : <Moon size={13} />}
        </button>
      </div>
    </header>
  );
}
