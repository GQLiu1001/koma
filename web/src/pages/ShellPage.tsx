import { useRef, useState, type FormEvent } from 'react';
import { api } from '../api/client';
import type { NodeItem } from '../types/koma';

interface ShellPageProps {
  node: NodeItem | null;
  toast: (msg: string) => void;
}

export function ShellPage({ node, toast }: ShellPageProps) {
  const [cmd, setCmd] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [histIdx, setHistIdx] = useState(-1);
  const [output, setOutput] = useState('$ ready — run commands over multiplexed SSH');
  const [running, setRunning] = useState(false);
  const preRef = useRef<HTMLPreElement>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = cmd.trim();
    if (!trimmed) return;
    if (trimmed === 'clear') {
      setOutput('');
      setCmd('');
      return;
    }
    if (!node) {
      toast('ERR // SELECT AN SSH NODE FIRST');
      return;
    }
    setHistory((h) => [trimmed, ...h].slice(0, 50));
    setHistIdx(-1);
    setCmd('');
    setRunning(true);
    setOutput((prev) => `${prev}\n${node.user}@${node.id}:~$ ${trimmed}\n`);
    try {
      const res = await api.exec(node.id, trimmed);
      setOutput((prev) => prev + (res.stdout || '') + (res.stderr || ''));
    } catch (err) {
      setOutput((prev) => prev + String(err) + '\n');
    } finally {
      setRunning(false);
      requestAnimationFrame(() => {
        if (preRef.current) preRef.current.scrollTop = preRef.current.scrollHeight;
      });
    }
  };

  return (
    <section className="page-enter space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">SHELL</h1>
        <span className="mono text-xs font-bold ink-muted">
          {node ? `${node.id} · ${node.user}@${node.host}:${node.port}` : 'NO NODE'}
        </span>
      </div>
      <div
        className="border-2 strong-border rounded-xl overflow-hidden flex flex-col h-[calc(100vh-196px)] min-h-[420px]"
        style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
      >
        <pre ref={preRef} className="flex-1 p-4 mono text-xs leading-6 overflow-y-auto whitespace-pre-wrap">
          {output}
        </pre>
        <form
          onSubmit={onSubmit}
          className="flex items-center gap-2 px-4 py-2.5 border-t border-white/15"
          style={{ background: 'var(--term-surface)' }}
        >
          <span className="mono text-xs font-extrabold accent">$</span>
          <input
            value={cmd}
            disabled={running}
            onChange={(e) => setCmd(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowUp' && history.length) {
                e.preventDefault();
                const next = Math.min(history.length - 1, histIdx + 1);
                setHistIdx(next);
                setCmd(history[next]);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                const next = histIdx - 1;
                setHistIdx(next);
                setCmd(next >= 0 ? history[next] : '');
              }
            }}
            autoComplete="off"
            placeholder="uname -a / df -h / podman ps / clear"
            className="flex-1 bg-transparent mono text-xs text-white focus:outline-none"
          />
          <button type="submit" disabled={running} className="btn-accent px-3 py-1 text-[11px] mono uppercase cursor-pointer">
            {running ? '...' : 'RUN'}
          </button>
        </form>
      </div>
    </section>
  );
}
