import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTopModalEscape } from './Modal';
import { TermSkeleton } from './TermSkeleton';

interface LogViewerModalProps {
  open: boolean;
  title: string;
  fetchLogs: (tail: number) => Promise<string>;
  onClose: () => void;
}

export function LogViewerModal({ open, title, fetchLogs, onClose }: LogViewerModalProps) {
  const [raw, setRaw] = useState('');
  const [loaded, setLoaded] = useState(false);
  const [tail, setTail] = useState(200);
  const [follow, setFollow] = useState(true);
  const [filter, setFilter] = useState('');
  const [fontSize, setFontSize] = useState(12);
  const [wrap, setWrap] = useState(true);
  const [copied, setCopied] = useState(false);
  const [scanSummary, setScanSummary] = useState<string | null>(null);
  const sessionSeqRef = useRef(0);
  const reqSeqRef = useRef(0);
  const inFlightSessionRef = useRef<number | null>(null);
  const fetchLogsRef = useRef(fetchLogs);
  fetchLogsRef.current = fetchLogs;

  useTopModalEscape(open, onClose);

  const load = async (n = tail, force = false) => {
    const mySession = sessionSeqRef.current;
    if (!force && inFlightSessionRef.current === mySession) return;
    inFlightSessionRef.current = mySession;
    const myReq = ++reqSeqRef.current;
    try {
      const txt = await fetchLogsRef.current(n);
      if (sessionSeqRef.current !== mySession || reqSeqRef.current !== myReq) return;
      setRaw(txt || '(empty)');
      setLoaded(true);
    } catch (e) {
      if (sessionSeqRef.current !== mySession || reqSeqRef.current !== myReq) return;
      setRaw(`ERROR: ${String(e)}`);
      setLoaded(true);
    } finally {
      if (inFlightSessionRef.current === mySession && reqSeqRef.current === myReq) {
        inFlightSessionRef.current = null;
      }
    }
  };

  useEffect(() => {
    sessionSeqRef.current += 1;
    inFlightSessionRef.current = null;
    if (!open) {
      setScanSummary(null);
      setLoaded(false);
      return;
    }
    setScanSummary(null);
    setLoaded(false);
    setRaw('');
    load(tail, true);
  }, [open, title, tail]);

  useEffect(() => {
    if (!open || !follow) return;
    const t = setInterval(() => load(tail, false), 3000);
    return () => clearInterval(t);
  }, [open, follow, tail, title]);

  if (!open) return null;

  const lines = raw.split('\n');
  const filtered = filter.trim()
    ? lines.filter((l) => l.toLowerCase().includes(filter.trim().toLowerCase()))
    : lines;

  const runPatternScan = () => {
    if (!loaded) return;
    const warns = lines.filter((l) => /\b(warn|warning|err|error|fail|failed|exception|oom|killed|denied|panic|fatal)\b/i.test(l));
    setScanSummary(
      [
        `TARGET   : ${title}`,
        `MATCHES  : ${warns.length} error/warning line(s) across ${lines.length} line(s)`,
        warns.length
          ? `LAST HIT : ${warns[warns.length - 1].trim()}`
          : 'LAST HIT : No error/OOM/panic keywords found in current window.',
      ].join('\n'),
    );
  };

  return createPortal(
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
              {loaded ? `${filtered.length} LINES` : 'LOADING'}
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
              disabled={!loaded}
              onClick={() => {
                navigator.clipboard
                  ?.writeText(filtered.join('\n'))
                  .then(() => {
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1600);
                  })
                  .catch(() => {});
              }}
              className="px-2.5 py-0.5 rounded-md border border-white/25 font-bold hover:border-white cursor-pointer mr-1 disabled:opacity-40"
            >
              {copied ? 'COPIED ✓' : 'COPY'}
            </button>
            <button
              type="button"
              disabled={!loaded}
              onClick={runPatternScan}
              className="px-2.5 py-0.5 rounded-md font-bold uppercase cursor-pointer mr-1 disabled:opacity-40"
              style={{ background: 'var(--accent)', color: '#FFF' }}
            >
              SCAN ERRORS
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

        {!loaded ? (
          <TermSkeleton lines={11} className="flex-1 p-4" />
        ) : (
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
        )}

        {scanSummary && (
          <div
            className="shrink-0 border-t border-white/15 p-3 mono text-xs space-y-1.5"
            style={{ background: 'var(--term-surface)' }}
          >
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-extrabold tracking-[0.14em] uppercase accent">PATTERN SCAN</span>
              <button
                type="button"
                onClick={() => setScanSummary(null)}
                className="text-[10px] font-bold hover:underline cursor-pointer"
                style={{ color: 'var(--term-muted)' }}
              >
                HIDE ×
              </button>
            </div>
            <pre className="text-[11px] leading-5 whitespace-pre-wrap max-h-32 overflow-y-auto">{scanSummary}</pre>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
