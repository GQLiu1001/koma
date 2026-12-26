import { useRef, useState } from 'react';
import { ChevronDown, Command, Moon, Pencil, Sun, Zap } from 'lucide-react';
import { api } from '../api/client';
import { useRunningTasks } from '../api/tasks';
import type { NodeItem, TabId } from '../types/koma';
import { PortalDropdown } from './PortalDropdown';

interface HeaderProps {
  booting: boolean;
  obsidian: boolean;
  nodes: NodeItem[];
  currentNodeId: string;
  version: string;
  pendingApprovals: number;
  onSelectNode: (id: string) => void;
  onSelectTab: (tab: TabId) => void;
  onEditNode: (node: NodeItem) => void;
  onRemoveNode: (id: string) => void;
  onOpenAddNode: () => void;
  onOpenPalette: () => void;
  onOpenAi: () => void;
  onOpenGuard: () => void;
  onToggleTheme: () => void;
  toast: (msg: string) => void;
}

export function Header({
  booting,
  obsidian,
  nodes,
  currentNodeId,
  version,
  pendingApprovals,
  onSelectNode,
  onSelectTab,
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
  const label = cur ? `${cur.user}@${cur.host} :${cur.port}` : 'NO NODE';

  const pingNode = async (id: string) => {
    setPingMap((m) => ({ ...m, [id]: '...' }));
    try {
      const res = await api.testNode(id);
      if (res.ok) {
        setPingMap((m) => ({ ...m, [id]: `${res.latency_ms}ms` }));
        toast(`SSH OK // ${id.toUpperCase()} (${res.latency_ms}ms)`);
      } else {
        setPingMap((m) => ({ ...m, [id]: 'ERR' }));
        toast(`ERR // ${res.error || 'SSH UNREACHABLE'}`);
      }
    } catch {
      setPingMap((m) => ({ ...m, [id]: 'ERR' }));
      toast(`ERR // ${id.toUpperCase()} UNREACHABLE`);
    }
  };

  return (
    <header className="relative surface border-b strong-border h-13 px-4 sm:px-5 py-2.5 flex items-center justify-between shrink-0 z-20">
      <div className="flex items-center gap-4 min-w-0">
        <div className="flex items-center gap-2.5 shrink-0">
          <div
            className="w-7 h-7 rounded-lg flex items-center justify-center"
            style={{ background: 'var(--inv-bg)', color: 'var(--inv-ink)' }}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
              <circle cx="8" cy="9.5" r="2.6" fill="currentColor" />
              <circle cx="16" cy="9.5" r="2.6" fill="currentColor" />
              <rect x="8.5" y="15.5" width="7" height="2.4" fill="var(--accent)" />
            </svg>
          </div>
          <div className="mono text-sm font-extrabold tracking-[0.22em] uppercase">KOMA</div>
        </div>

        <span className="h-5 w-px bg-[var(--line)] hidden sm:inline-block" />

        <div className="flex items-center gap-1.5 text-xs mono min-w-0">
          <button
            ref={triggerRef}
            type="button"
            onClick={() => {
              setConfirmDel(null);
              setMenuOpen((v) => !v);
            }}
            className="w-64 flex items-center justify-between gap-2 px-2.5 py-1 rounded-lg border strong-border surface hover:bg-[var(--surface-alt)] cursor-pointer transition-colors"
          >
            {booting ? (
              <span className="flex items-center gap-2 flex-1 min-w-0 py-0.5">
                <span className="skel h-2 w-2 rounded-full shrink-0" />
                <span className="skel h-3.5 w-36" />
              </span>
            ) : (
              <span className="flex items-center gap-2 min-w-0">
                <span className={`${cur ? 'dot-live' : 'dot-off'} shrink-0`} />
                <span className="font-bold truncate" title={label}>
                  {label}
                </span>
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
              <div className="px-3 py-4 text-center mono text-[11px] ink-muted">NO NODES</div>
            ) : (
              nodes.map((n) => {
                const active = n.id === currentNodeId;
                const txt = `${n.user}@${n.host} :${n.port}`;
                const armed = confirmDel === n.id;
                const ping = pingMap[n.id];
                return (
                  <div
                    key={n.id}
                    className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 mono text-xs ${
                      active ? 'surface-alt font-extrabold' : 'hover:bg-[var(--surface-alt)] ink-soft'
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
                        <span className={`${active ? 'dot-live' : 'dot-off'} shrink-0`} />
                        <span className="truncate" title={txt}>
                          {txt}
                        </span>
                      </div>
                      <div className="text-[10px] ink-muted pl-4 mt-0.5 truncate" title={`${n.id} · ${n.key_path}`}>
                        {n.id} · {n.key_path}
                      </div>
                    </button>

                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        title="Test SSH latency"
                        onClick={(e) => {
                          e.stopPropagation();
                          pingNode(n.id);
                        }}
                        className="btn-ghost px-1.5 py-0.5 text-[10px] inline-flex items-center gap-0.5 cursor-pointer"
                      >
                        <Zap size={10} className={ping && ping !== 'ERR' && ping !== '...' ? 'accent' : ''} />
                        <span>{ping || 'PING'}</span>
                      </button>
                      <button
                        type="button"
                        title="Edit node"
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
                          className="btn-accent px-1.5 py-0.5 text-[10px] cursor-pointer"
                        >
                          DEL?
                        </button>
                      ) : (
                        <button
                          type="button"
                          title="Remove node"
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
            className="btn-primary px-2.5 py-1 text-[11px] tracking-wider uppercase cursor-pointer shrink-0"
          >
            + NODE
          </button>
        </div>
      </div>

      <div className="flex items-center gap-2">
        {runningTasks.length > 0 && (
          <button
            type="button"
            onClick={() => onSelectTab(runningTasks[0].tab)}
            title="Click to jump to running background task"
            className="btn-accent px-2.5 py-1 text-[10px] mono tracking-wider uppercase cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap"
          >
            <span>● {runningTasks[0].label}</span>
            <span>{runningTasks[0].elapsedSec}S</span>
          </button>
        )}
        <span className="hidden xl:inline-block mono text-[11px] font-semibold ink-muted mr-1">
          v{version} · {nodes.length} {nodes.length === 1 ? 'NODE' : 'NODES'}
        </span>
        <button
          type="button"
          onClick={onOpenPalette}
          title="Command Palette (⌘K)"
          className="btn-ghost px-2.5 py-1 text-[11px] mono tracking-wider uppercase cursor-pointer hidden sm:inline-flex items-center gap-1"
        >
          <Command size={11} />
          <span>K</span>
        </button>
        <button
          type="button"
          onClick={onOpenAi}
          className="btn-ghost px-2.5 py-1 text-[11px] mono tracking-wider uppercase cursor-pointer flex items-center gap-1.5 whitespace-nowrap"
        >
          <span className={pendingApprovals > 0 ? 'dot-live' : 'dot-ok'} />
          <span>{pendingApprovals > 0 ? `AI · ${pendingApprovals}` : 'AI'}</span>
        </button>
        <button
          type="button"
          onClick={onOpenGuard}
          className="btn-ghost px-2.5 py-1 text-[11px] mono tracking-wider uppercase cursor-pointer flex items-center gap-1.5"
        >
          <span className="dot-live" />
          GUARD
        </button>
        <button
          type="button"
          onClick={onToggleTheme}
          title={obsidian ? 'Switch to Polar light theme' : 'Switch to Obsidian dark theme'}
          className="btn-ghost w-20 py-1 text-[11px] mono tracking-wider uppercase cursor-pointer inline-flex items-center justify-center gap-1.5"
        >
          {obsidian ? <Sun size={12} /> : <Moon size={12} />}
          <span>{obsidian ? 'LIGHT' : 'DARK'}</span>
        </button>
      </div>
    </header>
  );
}
