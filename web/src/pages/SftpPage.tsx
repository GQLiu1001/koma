import { useEffect, useState } from 'react';
import { FileText, Folder } from 'lucide-react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';

interface FsEntry {
  name: string;
  isDir: boolean;
  perm: string;
  size: string;
  date: string;
}

interface SftpPageProps {
  nodeId: string;
  toast: (msg: string) => void;
}

const sftpCache = new Map<string, FsEntry[]>();
const sftpCwdCache = new Map<string, string>();

export function SftpPage({ nodeId, toast }: SftpPageProps) {
  const initialCwd = (nodeId && sftpCwdCache.get(nodeId)) || '/root';
  const initialEntries = nodeId ? sftpCache.get(`${nodeId}:${initialCwd}`) : undefined;

  const [cwd, setCwd] = useState(initialCwd);
  const [entries, setEntries] = useState<FsEntry[]>(initialEntries ?? []);
  const [loading, setLoading] = useState(Boolean(nodeId && !initialEntries));
  const [editFile, setEditFile] = useState<{ path: string; content: string } | null>(null);

  const loadDir = async (dir = cwd, silent = false) => {
    if (!nodeId) return;
    const clean = dir.replace(/[^a-zA-Z0-9._/+-]/g, '') || '/';
    const key = `${nodeId}:${clean}`;
    setCwd(clean);
    sftpCwdCache.set(nodeId, clean);
    const hit = sftpCache.get(key);
    if (hit) {
      setEntries(hit);
      if (!silent) setLoading(false);
    } else if (!silent) {
      setLoading(true);
    }
    try {
      const res = await api.exec(nodeId, `ls -lhA --time-style=long-iso "${clean}" 2>&1 | tail -n +2 | head -n 100`);
      const parsed: FsEntry[] = res.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const p = line.split(/\s+/);
          if (p.length < 8) return null;
          return {
            perm: p[0],
            isDir: p[0].startsWith('d'),
            size: p[4],
            date: `${p[5]} ${p[6]}`,
            name: p.slice(7).join(' '),
          };
        })
        .filter((x): x is FsEntry => x !== null && x.name !== '.' && x.name !== '..');
      parsed.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      sftpCache.set(key, parsed);
      setEntries(parsed);
    } catch {
      if (!hit) setEntries([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!nodeId) {
      setEntries([]);
      setLoading(false);
      return;
    }
    const target = sftpCwdCache.get(nodeId) || '/root';
    const hit = sftpCache.get(`${nodeId}:${target}`);
    if (hit) {
      setCwd(target);
      setEntries(hit);
      setLoading(false);
      loadDir(target, true);
    } else {
      setCwd(target);
      setEntries([]);
      setLoading(true);
      loadDir(target, false);
    }
  }, [nodeId]);

  const joinPath = (base: string, name: string) => (base === '/' ? `/${name}` : `${base.replace(/\/$/, '')}/${name}`);

  const openFile = async (name: string) => {
    const full = joinPath(cwd, name);
    const res = await api.exec(nodeId, `head -c 65536 "${full}" 2>&1`);
    setEditFile({ path: full, content: res.stdout || '' });
  };

  const saveFile = async () => {
    if (!editFile) return;
    const b64 = btoa(unescape(encodeURIComponent(editFile.content)));
    const res = await api.exec(nodeId, `printf '%s' '${b64}' | base64 -d > "${editFile.path}"`);
    toast(res.exit_code === 0 ? `SAVED // ${editFile.path}` : 'ERR // SAVE FAILED');
    setEditFile(null);
    loadDir(cwd);
  };

  const goUp = () => {
    if (cwd === '/') return;
    const parts = cwd.split('/').filter(Boolean);
    parts.pop();
    loadDir('/' + parts.join('/'));
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-xl font-extrabold tracking-tight uppercase">SFTP</h1>
          <div className="flex items-center gap-1.5 mono text-xs">
            <button type="button" onClick={goUp} className="btn-ghost px-2.5 py-1 text-[11px] cursor-pointer">
              ..
            </button>
            <input
              value={cwd}
              onChange={(e) => setCwd(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && loadDir(cwd)}
              className="w-56 sm:w-72 px-2.5 py-1 surface border hairline focus:outline-none focus:border-[var(--accent)] font-bold"
            />
            <button type="button" onClick={() => loadDir(cwd)} className="btn-primary px-3 py-1 text-[11px] cursor-pointer">
              OPEN
            </button>
          </div>
        </div>
      </div>

      <div className="panel-card overflow-hidden">
        <table className="w-full table-fixed text-left border-collapse mono text-xs">
          <thead>
            <tr className="border-b hairline text-[10px] uppercase ink-muted surface-alt">
              <th className="py-2.5 px-3 font-bold">NAME</th>
              <th className="py-2.5 px-3 font-bold hidden sm:table-cell w-28">PERM</th>
              <th className="py-2.5 px-3 font-bold w-24">SIZE</th>
              <th className="py-2.5 px-3 font-bold hidden md:table-cell w-36">MODIFIED</th>
              <th className="py-2.5 px-3 font-bold text-right w-24">OP</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {!nodeId ? (
              <tr>
                <td colSpan={5} className="py-8 text-center ink-muted">
                  SELECT OR ADD AN SSH NODE TO BROWSE FILES
                </td>
              </tr>
            ) : loading ? (
              [0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
                <tr key={i}>
                  <td className="py-2.5 px-3">
                    <div className="flex items-center gap-2">
                      <span className="skel h-3.5 w-3.5 shrink-0" />
                      <span className="skel h-3.5" style={{ width: `${35 + ((i * 19) % 45)}%` }} />
                    </div>
                  </td>
                  <td className="py-2.5 px-3 hidden sm:table-cell">
                    <span className="skel h-3.5 w-20" />
                  </td>
                  <td className="py-2.5 px-3">
                    <span className="skel h-3.5 w-12" />
                  </td>
                  <td className="py-2.5 px-3 hidden md:table-cell">
                    <span className="skel h-3.5 w-28" />
                  </td>
                  <td className="py-2.5 px-3 text-right">
                    <span className="skel h-5 w-14 ml-auto" />
                  </td>
                </tr>
              ))
            ) : entries.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-8 text-center ink-muted">
                  EMPTY DIRECTORY
                </td>
              </tr>
            ) : (
              entries.map((e) => (
                <tr key={e.name} className="hover:bg-[var(--surface-alt)]">
                  <td className="py-2 px-3 font-bold overflow-hidden">
                    <button
                      type="button"
                      onClick={() => (e.isDir ? loadDir(joinPath(cwd, e.name)) : openFile(e.name))}
                      className="inline-flex items-center gap-2 max-w-full cursor-pointer hover:underline"
                    >
                      {e.isDir ? (
                        <Folder size={14} className="accent shrink-0" />
                      ) : (
                        <FileText size={14} className="ink-muted shrink-0" />
                      )}
                      <span className="truncate" title={e.name}>
                        {e.name}
                      </span>
                    </button>
                  </td>
                  <td className="py-2 px-3 ink-muted hidden sm:table-cell">{e.perm}</td>
                  <td className="py-2 px-3 ink-soft">{e.size}</td>
                  <td className="py-2 px-3 ink-muted hidden md:table-cell">{e.date}</td>
                  <td className="py-2 px-3 text-right">
                    {!e.isDir && (
                      <button
                        type="button"
                        onClick={() => openFile(e.name)}
                        className="btn-ghost w-14 py-0.5 text-center text-[10px] uppercase cursor-pointer"
                      >
                        EDIT
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal open={!!editFile} title={`EDIT // ${editFile?.path || ''}`} onClose={() => setEditFile(null)}>
        {editFile && (
          <div className="flex flex-col flex-1 min-h-0 gap-3 mono text-xs">
            <textarea
              value={editFile.content}
              onChange={(e) => setEditFile({ ...editFile, content: e.target.value })}
              className="flex-1 w-full p-3 surface-alt border hairline focus:outline-none focus:border-[var(--accent)] resize-none"
            />
            <div className="shrink-0 flex justify-end gap-2 pt-2 border-t hairline">
              <button type="button" onClick={() => setEditFile(null)} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
                CANCEL
              </button>
              <button type="button" onClick={saveFile} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
                SAVE
              </button>
            </div>
          </div>
        )}
      </Modal>
    </section>
  );
}
