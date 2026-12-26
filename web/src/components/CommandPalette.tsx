import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search } from 'lucide-react';
import { useTopModalEscape } from './Modal';
import type { GuardTab } from '../modals/GuardModal';
import type { NodeItem, TabId } from '../types/koma';

export interface PaletteAction {
  id: string;
  group: string;
  label: string;
  hint?: string;
  shortcut?: string;
  run: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  nodes: NodeItem[];
  currentNodeId: string;
  onClose: () => void;
  onSelectTab: (tab: TabId) => void;
  onSelectNode: (id: string) => void;
  onOpenAddNode: () => void;
  onOpenAi: () => void;
  onOpenGuard: (tab: GuardTab) => void;
  onOpenCerts: () => void;
  onToggleTheme: () => void;
}

const TAB_LIST: { id: TabId; label: string; shortcut: string }[] = [
  { id: 'node', label: 'Node', shortcut: '⌘1' },
  { id: 'services', label: 'Services', shortcut: '⌘2' },
  { id: 'podman', label: 'Podman', shortcut: '⌘3' },
  { id: 'docker', label: 'Docker', shortcut: '⌘4' },
  { id: 'release', label: 'Release', shortcut: '⌘5' },
  { id: 'deploy', label: 'Deploy', shortcut: '⌘6' },
  { id: 'proxy', label: 'Proxy', shortcut: '⌘7' },
  { id: 'sftp', label: 'SFTP', shortcut: '⌘8' },
  { id: 'store', label: 'Store', shortcut: '⌘9' },
  { id: 'shell', label: 'Shell', shortcut: '⌘0' },
];

export function CommandPalette({
  open,
  nodes,
  currentNodeId,
  onClose,
  onSelectTab,
  onSelectNode,
  onOpenAddNode,
  onOpenAi,
  onOpenGuard,
  onOpenCerts,
  onToggleTheme,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [idx, setIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useTopModalEscape(open, onClose);

  const actions = useMemo<PaletteAction[]>(() => {
    const list: PaletteAction[] = [];

    for (const t of TAB_LIST) {
      list.push({
        id: `tab:${t.id}`,
        group: 'NAVIGATE',
        label: t.label,
        shortcut: t.shortcut,
        run: () => onSelectTab(t.id),
      });
    }

    for (const n of nodes) {
      list.push({
        id: `node:${n.id}`,
        group: 'NODES',
        label: n.id,
        hint: `${n.user}@${n.host}:${n.port}${n.id === currentNodeId ? ' · ACTIVE' : ''}`,
        run: () => onSelectNode(n.id),
      });
    }

    list.push(
      { id: 'act:add-node', group: 'Actions', label: 'Add or import SSH host', run: onOpenAddNode },
      { id: 'act:ai', group: 'Actions', label: 'AI MCP gateway & approvals', run: onOpenAi },
      { id: 'act:f2b', group: 'Actions', label: 'Fail2Ban banned IPs & event logs', run: () => onOpenGuard('fail2ban') },
      { id: 'act:fw', group: 'Actions', label: 'Firewall rules (UFW)', run: () => onOpenGuard('firewall') },
      { id: 'act:auth', group: 'Actions', label: 'SSH login & brute-force logs', run: () => onOpenGuard('auth') },
      { id: 'act:alerts', group: 'Actions', label: 'Alerts & server snapshots', run: () => onOpenGuard('alerts') },
      { id: 'act:certs', group: 'Actions', label: 'TLS certificates & DNS-01', run: onOpenCerts },
      { id: 'act:theme', group: 'Actions', label: 'Toggle dark / light theme', run: onToggleTheme },
    );

    return list;
  }, [nodes, currentNodeId, onSelectTab, onSelectNode, onOpenAddNode, onOpenAi, onOpenGuard, onOpenCerts, onToggleTheme]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return actions;
    return actions.filter(
      (a) =>
        a.label.toLowerCase().includes(q) ||
        a.group.toLowerCase().includes(q) ||
        (a.hint || '').toLowerCase().includes(q),
    );
  }, [actions, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setIdx(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    setIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open || !listRef.current) return;
    const itemEl = listRef.current.querySelector<HTMLElement>(`[data-pidx="${idx}"]`);
    itemEl?.scrollIntoView({ block: 'nearest' });
  }, [idx, open]);

  if (!open) return null;

  const execAt = (i: number) => {
    const item = filtered[i];
    if (!item) return;
    onClose();
    item.run();
  };

  return createPortal(
    <div
      className="fixed inset-0 bg-black/55 flex items-start justify-center pt-[14vh] p-4 z-[55] modal-bg-anim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="surface border-2 strong-border rounded-xl overflow-hidden w-full max-w-lg shadow-2xl modal-pop-anim mono text-xs">
        <div className="px-4 py-3 border-b hairline flex items-center gap-2.5">
          <Search size={14} className="ink-muted shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setIdx((v) => (filtered.length ? (v + 1) % filtered.length : 0));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setIdx((v) => (filtered.length ? (v - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                execAt(idx);
              }
            }}
            placeholder="Jump to page, node, or action..."
            className="flex-1 bg-transparent text-xs font-bold focus:outline-none"
          />
          <span className="text-[10px] ink-muted px-1.5 py-0.5 rounded border hairline">ESC</span>
        </div>

        <div ref={listRef} className="max-h-80 overflow-y-auto p-1.5 space-y-0.5">
          {filtered.length === 0 ? (
            <div className="py-8 text-center ink-muted text-[11px]">NO MATCHING COMMANDS</div>
          ) : (
            filtered.map((item, i) => {
              const selected = i === idx;
              return (
                <button
                  key={item.id}
                  data-pidx={i}
                  type="button"
                  onMouseEnter={() => setIdx(i)}
                  onClick={() => execAt(i)}
                  className={`w-full px-3 py-2 rounded-lg flex items-center justify-between gap-3 text-left cursor-pointer transition-colors ${
                    selected ? 'surface-alt' : ''
                  }`}
                  style={selected ? { boxShadow: 'inset 3px 0 0 var(--accent)' } : undefined}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="text-[9px] font-bold tracking-wider ink-muted w-16 shrink-0">{item.group}</span>
                    <span className="font-extrabold truncate">{item.label}</span>
                    {item.hint && <span className="text-[10px] ink-muted truncate">{item.hint}</span>}
                  </div>
                  {item.shortcut && (
                    <span className="text-[10px] font-bold ink-muted px-1.5 py-0.5 rounded border hairline shrink-0">
                      {item.shortcut}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
