import { useEffect, useState } from 'react';

interface LogViewerModalProps {
  open: boolean;
  title: string;
  fetchLogs: (tail: number) => Promise<string>;
  onClose: () => void;
}

export function LogViewerModal({ open, title, fetchLogs, onClose }: LogViewerModalProps) {
  const [raw, setRaw] = useState('');
  const [tail, setTail] = useState(200);
  const [follow, setFollow] = useState(true);
  const [filter, setFilter] = useState('');
  const [fontSize, setFontSize] = useState(12);
  const [wrap, setWrap] = useState(true);
  const [aiDiag, setAiDiag] = useState<string | null>(null);

  const load = async (n = tail) => {
    try {
      const txt = await fetchLogs(n);
      setRaw(txt || '(empty)');
    } catch (e) {
      setRaw(String(e));
    }
  };

  useEffect(() => {
    if (!open) {
      setAiDiag(null);
      return;
    }
    setRaw('Fetching live logs over SSH...');
    load(tail);
    if (!follow) return;
    const t = setInterval(() => load(tail), 3000);
    return () => clearInterval(t);
  }, [open, tail, follow, title]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const lines = raw.split('\n');
  const filtered = filter.trim()
    ? lines.filter((l) => l.toLowerCase().includes(filter.trim().toLowerCase()))
    : lines;

  const runDiagnose = () => {
    const sample = lines.slice(-30);
    const warns = sample.filter((l) => /warn|err|fail|exception|oom|killed|denied|panic/i.test(l));
    setAiDiag(
      [
        `TARGET   : ${title}`,
        `SIGNALS  : ${warns.length} warning/error line(s) in last ${sample.length} lines`,
        warns.length
          ? `EVIDENCE : ${warns[warns.length - 1].trim()}`
          : 'EVIDENCE : No error/panic signatures detected in current tail window.',
        `NEXT     : ${
          warns.length
            ? 'Inspect upstream dependency or queue a container restart via AI // MCP.'
            : 'Service logs look clean.'
        }`,
      ].join('\n'),
    );
  };

  return (
    <div
      className="fixed inset-0 bg-black/65 flex items-center justify-center p-4 z-50 modal-bg-anim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="border-2 strong-border rounded-xl overflow-hidden w-full max-w-3xl h-[66vh] flex flex-col shadow-2xl modal-pop-anim"
        style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
      >
        <div
          className="px-4 py-2.5 border-b border-white/15 flex items-center justify-between gap-2"
          style={{ background: 'var(--term-surface)' }}
        >
          <div className="flex items-center gap-2 mono text-xs min-w-0">
            <span className={follow ? 'dot-live' : 'dot-off'} />
            <span className="font-extrabold tracking-wider uppercase truncate" title={title}>
              {title}
            </span>
            <span
              className="text-[10px] px-1.5 py-0.5 rounded-md border border-white/20 shrink-0"
              style={{ color: 'var(--term-muted)' }}
            >
              {filtered.length} LINES
            </span>
          </div>
          <button type="button" onClick={onClose} className="mono text-xs font-bold hover:underline cursor-pointer">
            ESC ×
          </button>
        </div>

        <div
          className="px-3.5 py-2 border-b border-white/10 flex flex-wrap items-center justify-between gap-2 mono text-[11px]"
          style={{ background: 'var(--term-surface)' }}
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setFollow((v) => !v)}
              className="w-24 py-1 text-center rounded-md font-bold uppercase cursor-pointer"
              style={
                follow
                  ? { background: 'var(--accent)', color: '#FFF' }
                  : { border: '1px solid rgba(255,255,255,0.2)' }
              }
            >
              {follow ? '● TAIL: ON' : '○ TAIL: OFF'}
            </button>
            <button
              type="button"
              onClick={() => load(tail)}
              className="px-2 py-1 rounded-md font-bold uppercase border border-white/20 hover:border-white cursor-pointer"
            >
              ↻
            </button>
            <div className="inline-flex items-center border border-white/20 rounded-md overflow-hidden">
              {[50, 200, 500, 1000].map((n) => (
                <button
                  key={n}
                  type="button"
                  onClick={() => setTail(n)}
                  className="px-2 py-1 font-bold cursor-pointer"
                  style={tail === n ? { background: 'var(--accent)', color: '#FFF' } : undefined}
                >
                  {n === 1000 ? '1K' : n}
                </button>
              ))}
            </div>
            <input
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="filter..."
              className="bg-black border border-white/20 rounded-md px-2.5 py-1 text-xs text-white focus:outline-none focus:border-[var(--accent)] w-32 sm:w-40"
            />
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={runDiagnose}
              className="px-2.5 py-0.5 rounded-md font-bold uppercase cursor-pointer mr-1"
              style={{ background: 'var(--accent)', color: '#FFF' }}
            >
              AI DIAGNOSE
            </button>
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.max(9, s - 1))}
              className="px-2 py-0.5 rounded-md border border-white/25 font-bold hover:border-white cursor-pointer"
            >
              A-
            </button>
            <span className="w-9 text-center font-bold">{fontSize}px</span>
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.min(18, s + 1))}
              className="px-2 py-0.5 rounded-md border border-white/25 font-bold hover:border-white cursor-pointer"
            >
              A+
            </button>
            <button
              type="button"
              onClick={() => setWrap((w) => !w)}
              className="ml-1 w-20 py-0.5 text-center rounded-md border border-white/25 font-bold hover:border-white cursor-pointer"
            >
              {wrap ? 'WRAP: ON' : 'WRAP: OFF'}
            </button>
          </div>
        </div>

        <pre
          className="flex-1 p-3.5 mono overflow-auto leading-relaxed"
          style={{
            fontSize: `${fontSize}px`,
            whiteSpace: wrap ? 'pre-wrap' : 'pre',
            wordBreak: wrap ? 'break-all' : 'normal',
          }}
        >
          {filtered.join('\n')}
        </pre>

        {aiDiag && (
          <div
            className="shrink-0 border-t border-white/15 p-3 mono text-xs space-y-1.5"
            style={{ background: 'var(--term-surface)' }}
          >
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold tracking-[0.14em] uppercase accent">AI DIAGNOSIS</span>
              <button
                type="button"
                onClick={() => setAiDiag(null)}
                className="text-[10px] font-bold hover:underline cursor-pointer"
                style={{ color: 'var(--term-muted)' }}
              >
                HIDE ×
              </button>
            </div>
            <pre className="text-[11px] leading-5 whitespace-pre-wrap max-h-32 overflow-y-auto">{aiDiag}</pre>
          </div>
        )}
      </div>
    </div>
  );
}
