import { useEffect, useImperativeHandle, useRef, useState, forwardRef } from 'react';
import { Plus, X } from 'lucide-react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { api } from '../api/client';
import { nodeSignature, nodeTargetFingerprint, type NodeItem } from '../types/koma';

export type PtyConnState = 'idle' | 'connecting' | 'live' | 'closed';

interface ShellPageProps {
  node: NodeItem | null;
  allNodes?: NodeItem[];
  visible?: boolean;
  onSelectNode?: (id: string) => void;
  toast: (msg: string) => void;
}

interface ShellSessionTab {
  tabId: string;
  sig: string;
  node: NodeItem;
  seq: number;
}

interface ShellPaneHandle {
  clear: () => void;
  focus: () => void;
}

interface ShellPaneProps {
  session: ShellSessionTab;
  active: boolean;
  visible: boolean;
  onStateChange: (tabId: string, state: PtyConnState) => void;
  toast: (msg: string) => void;
}

const ShellPane = forwardRef<ShellPaneHandle, ShellPaneProps>(function ShellPane(
  { session, active, visible, onStateChange, toast },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  useImperativeHandle(ref, () => ({
    clear: () => termRef.current?.clear(),
    focus: () => termRef.current?.focus(),
  }));

  useEffect(() => {
    if (!hostRef.current) return;
    let cancelled = false;
    const container = hostRef.current;
    container.innerHTML = '';
    const sNode = session.node;

    const term = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontSize: 13,
      lineHeight: 1.35,
      fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace',
      theme: {
        background: '#111113',
        foreground: '#EDEDEC',
        cursor: '#D9531E',
        cursorAccent: '#111113',
        selectionBackground: 'rgba(217, 83, 30, 0.35)',
        black: '#1A1A1D',
        red: '#E85D4A',
        green: '#65C466',
        yellow: '#E5B567',
        blue: '#6BA4E8',
        magenta: '#C792EA',
        cyan: '#66C7C7',
        white: '#EDEDEC',
        brightBlack: '#6E6E76',
        brightWhite: '#FFFFFF',
      },
      scrollback: 3000,
    });

    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    try {
      fit.fit();
    } catch {
      // hidden container before visible layout
    }

    termRef.current = term;
    fitRef.current = fit;

    onStateChange(session.tabId, 'connecting');
    term.writeln(`\x1b[90m$ connecting SSH PTY -> ${sNode.user}@${sNode.host}:${sNode.port}...\x1b[0m`);

    let activeWs: WebSocket | null = null;
    const dataSub = term.onData((data) => {
      if (activeWs && activeWs.readyState === WebSocket.OPEN) {
        activeWs.send(data);
      }
    });

    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (rect && (rect.width < 40 || rect.height < 40)) return;
      try {
        fit.fit();
        if (activeWs && activeWs.readyState === WebSocket.OPEN) {
          activeWs.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
      } catch {
        // ignore layout race
      }
    });
    ro.observe(container);

    api
      .ptyWsUrl(sNode.id, term.cols || 100, term.rows || 30, nodeTargetFingerprint(sNode))
      .then((wsUrl) => {
        if (cancelled) return;
        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs = ws;
        wsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) return;
          onStateChange(session.tabId, 'live');
          if (active && visible) term.focus();
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        };

        ws.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            term.write(new Uint8Array(ev.data));
          } else if (typeof ev.data === 'string') {
            term.write(ev.data);
          } else if (ev.data instanceof Blob) {
            ev.data.arrayBuffer().then((buf) => term.write(new Uint8Array(buf)));
          }
        };

        ws.onerror = () => {
          if (cancelled) return;
          onStateChange(session.tabId, 'closed');
          toast(`Terminal connection failed (${sNode.id})`);
        };

        ws.onclose = () => {
          if (cancelled) return;
          onStateChange(session.tabId, 'closed');
          term.writeln('\r\n\x1b[90m[SSH PTY session closed — click Reconnect to start a new session]\x1b[0m');
        };
      })
      .catch(() => {
        if (!cancelled) {
          onStateChange(session.tabId, 'closed');
          toast(`Terminal authentication failed (${sNode.id})`);
        }
      });

    return () => {
      cancelled = true;
      ro.disconnect();
      dataSub.dispose();
      if (activeWs && (activeWs.readyState === WebSocket.OPEN || activeWs.readyState === WebSocket.CONNECTING)) {
        activeWs.close();
      }
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      wsRef.current = null;
    };
  }, [session.sig, session.seq]);

  useEffect(() => {
    if (!visible || !active || !termRef.current || !fitRef.current) return;
    const id = requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
        const term = termRef.current;
        const ws = wsRef.current;
        if (term && ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        }
        term?.focus();
      } catch {
        // ignore layout timing race
      }
    });
    return () => cancelAnimationFrame(id);
  }, [visible, active]);

  return (
    <div
      className={active ? 'w-full h-full block' : 'w-full h-full hidden'}
      onClick={() => termRef.current?.focus()}
    >
      <div ref={hostRef} className="w-full h-full" />
    </div>
  );
});

let nextTabCounter = 1;

export function ShellPage({ node, allNodes, visible = true, onSelectNode, toast }: ShellPageProps) {
  const [sessions, setSessions] = useState<ShellSessionTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string>('');
  const [connStates, setConnStates] = useState<Record<string, PtyConnState>>({});
  const paneRefs = useRef<Record<string, ShellPaneHandle | null>>({});

  const sig = nodeSignature(node);

  // Prune sessions whose node was deleted or edited to a different host IP/port
  useEffect(() => {
    if (!allNodes) return;
    const validSigs = new Set(allNodes.map((n) => nodeSignature(n)));
    setSessions((prev) => {
      const kept = prev.filter((s) => validSigs.has(s.sig));
      return kept.length === prev.length ? prev : kept;
    });
  }, [allNodes]);

  // P1-05 & Section 七 #4: ONLY open or auto-switch terminal sessions when ShellPage is actually visible!
  // Switching the top-bar host while viewing Node/Release NEVER kills existing PTYs or opens background SSH connections.
  useEffect(() => {
    if (!visible || !node || !sig) return;
    setSessions((prev) => {
      const existing = prev.find((s) => s.sig === sig);
      if (existing) {
        setActiveTabId(existing.tabId);
        return prev;
      }
      const created: ShellSessionTab = {
        tabId: `pty-${nextTabCounter++}`,
        sig,
        node,
        seq: 0,
      };
      setActiveTabId(created.tabId);
      return [...prev, created];
    });
  }, [visible, sig]);

  // Ensure activeTabId always points to a surviving tab if one was closed/pruned, and sync top-bar host when visible (P1-01)
  useEffect(() => {
    if (sessions.length === 0) {
      if (activeTabId !== '') setActiveTabId('');
      return;
    }
    if (!sessions.some((s) => s.tabId === activeTabId)) {
      const fallback = sessions[sessions.length - 1];
      setActiveTabId(fallback.tabId);
      if (visible && fallback.node.id !== node?.id) {
        onSelectNode?.(fallback.node.id);
      }
    }
  }, [sessions, activeTabId]);

  const activeSession = sessions.find((s) => s.tabId === activeTabId) || null;
  const activeConnState: PtyConnState = activeSession
    ? connStates[activeSession.tabId] || 'connecting'
    : 'idle';

  const openAdditionalTabForCurrentNode = () => {
    const targetNode = activeSession?.node || node;
    if (!targetNode) return;
    const created: ShellSessionTab = {
      tabId: `pty-${nextTabCounter++}`,
      sig: nodeSignature(targetNode),
      node: targetNode,
      seq: 0,
    };
    setSessions((prev) => [...prev, created]);
    setActiveTabId(created.tabId);
  };

  const closeSessionTab = (tabId: string) => {
    delete paneRefs.current[tabId];
    setSessions((prev) => prev.filter((s) => s.tabId !== tabId));
    setConnStates((prev) => {
      const next = { ...prev };
      delete next[tabId];
      return next;
    });
  };

  const reconnectActive = () => {
    if (!activeSession) {
      if (node && sig) {
        const created: ShellSessionTab = {
          tabId: `pty-${nextTabCounter++}`,
          sig,
          node,
          seq: 0,
        };
        setSessions([created]);
        setActiveTabId(created.tabId);
      }
      return;
    }
    setSessions((prev) =>
      prev.map((s) => (s.tabId === activeSession.tabId ? { ...s, seq: s.seq + 1 } : s)),
    );
  };

  return (
    <section className="page-enter space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-lg font-bold tracking-tight shrink-0">Shell</h1>
          <span className="mono text-xs ink-muted truncate">
            {activeSession
              ? `${activeSession.node.id} · ${activeSession.node.user}@${activeSession.node.host}:${activeSession.node.port}`
              : node
                ? `${node.id} · ${node.user}@${node.host}:${node.port}`
                : 'No host selected'}
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs">
          <span className="inline-flex items-center gap-1.5 mono text-[11px] font-semibold ink-muted mr-1">
            <span
              className={
                activeConnState === 'live'
                  ? 'dot-healthy'
                  : activeConnState === 'connecting'
                    ? 'dot-warn'
                    : 'dot-off'
              }
            />
            {activeConnState === 'live'
              ? 'Connected'
              : activeConnState === 'connecting'
                ? 'Connecting…'
                : activeConnState === 'closed'
                  ? 'Disconnected'
                  : 'Idle'}
          </span>
          <button
            type="button"
            disabled={!activeSession}
            onClick={() => activeSession && paneRefs.current[activeSession.tabId]?.clear()}
            className="btn-ghost px-2.5 py-1 text-xs cursor-pointer disabled:opacity-40"
          >
            Clear
          </button>
          <button
            type="button"
            disabled={!activeSession && !node}
            onClick={reconnectActive}
            className="btn-primary px-3 py-1 text-xs cursor-pointer disabled:opacity-40"
          >
            {activeSession ? 'Reconnect' : 'Open Session'}
          </button>
        </div>
      </div>

      {sessions.length > 0 && (
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 text-xs">
          {sessions.map((s, idx) => {
            const st = connStates[s.tabId] || 'connecting';
            const isAct = s.tabId === activeSession?.tabId;
            const sameHostCount = sessions.filter((x) => x.sig === s.sig).length;
            const sameHostIdx =
              sameHostCount > 1
                ? sessions.filter((x) => x.sig === s.sig).findIndex((x) => x.tabId === s.tabId) + 1
                : 0;
            return (
              <div
                key={s.tabId}
                className={`inline-flex items-center gap-2 px-2.5 py-1 rounded-lg border hairline mono text-[11px] shrink-0 ${
                  isAct ? 'surface font-semibold' : 'surface-alt ink-muted'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setActiveTabId(s.tabId);
                    // P1-01: Keep top-bar host selector synchronized with the active terminal tab!
                    if (s.node.id !== node?.id) {
                      onSelectNode?.(s.node.id);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 cursor-pointer"
                  title={`${s.node.user}@${s.node.host}:${s.node.port}`}
                >
                  <span
                    className={
                      st === 'live' ? 'dot-healthy' : st === 'connecting' ? 'dot-warn' : 'dot-off'
                    }
                  />
                  <span>
                    {s.node.id}
                    {sameHostIdx > 0 ? ` #${sameHostIdx}` : idx >= 0 ? '' : ''}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => closeSessionTab(s.tabId)}
                  title="Close PTY session"
                  className="ink-muted hover:ink cursor-pointer p-0.5"
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}
          {(activeSession || node) && (
            <button
              type="button"
              onClick={openAdditionalTabForCurrentNode}
              title="New terminal tab on current host"
              className="btn-ghost px-2 py-1 text-[11px] inline-flex items-center gap-1 cursor-pointer shrink-0"
            >
              <Plus size={11} />
              <span>Tab</span>
            </button>
          )}
        </div>
      )}

      {!node && sessions.length === 0 ? (
        <div className="panel-card p-10 text-center text-xs ink-muted">
          Select or add an SSH host to launch an interactive terminal
        </div>
      ) : sessions.length === 0 ? (
        <div className="panel-card p-10 text-center space-y-3 text-xs">
          <div className="ink-muted">No active terminal sessions open</div>
          <button
            type="button"
            onClick={reconnectActive}
            className="btn-primary px-3.5 py-1.5 text-xs cursor-pointer"
          >
            Connect to {node?.id}
          </button>
        </div>
      ) : (
        <div
          className="border-2 strong-border rounded-xl overflow-hidden p-3 h-[calc(100vh-232px)] min-h-[420px]"
          style={{ background: '#111113' }}
        >
          {sessions.map((s) => (
            <ShellPane
              key={s.tabId}
              ref={(h) => {
                paneRefs.current[s.tabId] = h;
              }}
              session={s}
              active={s.tabId === activeSession?.tabId}
              visible={visible}
              onStateChange={(id, st) => setConnStates((prev) => ({ ...prev, [id]: st }))}
              toast={toast}
            />
          ))}
        </div>
      )}
    </section>
  );
}
