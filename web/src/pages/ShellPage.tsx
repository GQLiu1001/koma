import { useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { api } from '../api/client';
import { nodeSignature, type NodeItem } from '../types/koma';

interface ShellPageProps {
  node: NodeItem | null;
  visible?: boolean;
  toast: (msg: string) => void;
}

export function ShellPage({ node, visible = true, toast }: ShellPageProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const [connState, setConnState] = useState<'idle' | 'connecting' | 'live' | 'closed'>('idle');
  const [sessionSeq, setSessionSeq] = useState(0);

  const sig = nodeSignature(node);

  useEffect(() => {
    if (!node || !hostRef.current) {
      setConnState('idle');
      return;
    }

    let cancelled = false;
    const container = hostRef.current;
    container.innerHTML = '';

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
    fit.fit();

    termRef.current = term;
    fitRef.current = fit;

    setConnState('connecting');
    term.writeln(`\x1b[90m$ connecting SSH PTY -> ${node.user}@${node.host}:${node.port}...\x1b[0m`);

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
      .ptyWsUrl(node.id, term.cols, term.rows)
      .then((wsUrl) => {
        if (cancelled) return;
        const ws = new WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs = ws;
        wsRef.current = ws;

        ws.onopen = () => {
          if (cancelled) return;
          setConnState('live');
          term.focus();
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
          setConnState('closed');
          toast('ERR // PTY CONNECTION FAILED');
        };

        ws.onclose = () => {
          if (cancelled) return;
          setConnState('closed');
          term.writeln('\r\n\x1b[90m[SSH PTY session closed — click RECONNECT to start a new session]\x1b[0m');
        };
      })
      .catch(() => {
        if (!cancelled) {
          setConnState('closed');
          toast('ERR // PTY AUTH FAILED');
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
  }, [sig, sessionSeq]);

  useEffect(() => {
    if (!visible || !termRef.current || !fitRef.current) return;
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
  }, [visible]);

  return (
    <section className="page-enter space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <div className="flex items-center gap-3 min-w-0">
          <h1 className="text-lg font-bold tracking-tight shrink-0">Shell</h1>
          <span className="mono text-xs ink-muted truncate">
            {node ? `${node.id} · ${node.user}@${node.host}:${node.port}` : 'NO NODE'}
          </span>
        </div>
        <div className="flex items-center gap-2 mono text-xs">
          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold ink-muted mr-1">
            <span
              className={
                connState === 'live'
                  ? 'dot-healthy'
                  : connState === 'connecting'
                    ? 'dot-warn'
                    : 'dot-off'
              }
            />
            {connState === 'live'
              ? 'Connected'
              : connState === 'connecting'
                ? 'Connecting…'
                : connState === 'closed'
                  ? 'Disconnected'
                  : 'Idle'}
          </span>
          <button
            type="button"
            disabled={!node}
            onClick={() => termRef.current?.clear()}
            className="btn-ghost w-16 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-40"
          >
            CLEAR
          </button>
          <button
            type="button"
            disabled={!node}
            onClick={() => setSessionSeq((n) => n + 1)}
            className="btn-primary w-24 py-1 text-center text-[10px] uppercase cursor-pointer disabled:opacity-40"
          >
            RECONNECT
          </button>
        </div>
      </div>

      {!node ? (
        <div className="panel-card p-10 text-center mono text-xs ink-muted">
          SELECT OR ADD AN SSH NODE TO LAUNCH AN INTERACTIVE PTY TERMINAL
        </div>
      ) : (
        <div
          className="border-2 strong-border rounded-xl overflow-hidden p-3 h-[calc(100vh-196px)] min-h-[420px]"
          style={{ background: '#111113' }}
          onClick={() => termRef.current?.focus()}
        >
          <div ref={hostRef} className="w-full h-full" />
        </div>
      )}
    </section>
  );
}
