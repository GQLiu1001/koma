import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Download, FilePlus, FileText, Folder, FolderPlus, RefreshCw, Upload } from 'lucide-react';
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

function shellQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function SftpPage({ nodeId, toast }: SftpPageProps) {
  const initialCwd = (nodeId && sftpCwdCache.get(nodeId)) || '/root';
  const initialEntries = nodeId ? sftpCache.get(`${nodeId}:${initialCwd}`) : undefined;

  const [cwd, setCwd] = useState(initialCwd);
  const [pathInput, setPathInput] = useState(initialCwd);
  const [editingPath, setEditingPath] = useState(false);
  const [entries, setEntries] = useState<FsEntry[]>(initialEntries ?? []);
  const [loading, setLoading] = useState(Boolean(nodeId && !initialEntries));
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [armedDel, setArmedDel] = useState<string | null>(null);

  const [editFile, setEditFile] = useState<{ path: string; content: string } | null>(null);
  const [createModal, setCreateModal] = useState<'file' | 'dir' | null>(null);
  const [newName, setNewName] = useState('');
  const [renameTarget, setRenameTarget] = useState<string | null>(null);
  const [renameVal, setRenameVal] = useState('');

  const fileInputRef = useRef<HTMLInputElement>(null);

  const joinPath = (base: string, name: string) =>
    base === '/' ? `/${name}` : `${base.replace(/\/$/, '')}/${name}`;

  const loadDir = async (dir = cwd, silent = false) => {
    if (!nodeId) return;
    const clean = dir.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    const key = `${nodeId}:${clean}`;
    setCwd(clean);
    setPathInput(clean);
    sftpCwdCache.set(nodeId, clean);
    const hit = sftpCache.get(key);
    if (hit) {
      setEntries(hit);
      if (!silent) setLoading(false);
    } else if (!silent) {
      setLoading(true);
    }
    try {
      const res = await api.exec(
        nodeId,
        `ls -lhA --time-style=long-iso ${shellQuote(clean)} 2>&1 | tail -n +2 | head -n 200`,
      );
      if (res.exit_code !== 0 && !res.stdout.trim()) {
        toast(`ERR // ${res.stderr.trim() || 'LIST FAILED'}`);
        if (!hit) setEntries([]);
        return;
      }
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
    setCwd(target);
    setPathInput(target);
    if (hit) {
      setEntries(hit);
      setLoading(false);
      loadDir(target, true);
    } else {
      setEntries([]);
      setLoading(true);
      loadDir(target, false);
    }
  }, [nodeId]);

  const openFile = async (name: string) => {
    const full = joinPath(cwd, name);
    const res = await api.exec(nodeId, `head -c 65536 ${shellQuote(full)} 2>&1`);
    setEditFile({ path: full, content: res.stdout || '' });
  };

  const saveFile = async () => {
    if (!editFile) return;
    const blob = new File([editFile.content], 'edit', { type: 'text/plain' });
    try {
      await api.uploadFile(nodeId, editFile.path, blob);
      toast(`SAVED // ${editFile.path}`);
      setEditFile(null);
      loadDir(cwd, true);
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    }
  };

  const uploadFiles = async (files: FileList | File[]) => {
    if (!nodeId || !files.length) return;
    setUploading(true);
    let ok = 0;
    try {
      for (const f of Array.from(files)) {
        const dest = joinPath(cwd, f.name);
        await api.uploadFile(nodeId, dest, f);
        ok += 1;
      }
      toast(`UPLOADED ${ok} FILE(S) → ${cwd}`);
      await loadDir(cwd, true);
    } catch (e) {
      toast(`ERR // UPLOAD FAILED: ${String(e)}`);
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (e: DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files?.length) {
      uploadFiles(e.dataTransfer.files);
    }
  };

  const handleCreate = async () => {
    const clean = newName.trim().replace(/\//g, '');
    if (!clean || !createModal) return;
    const full = joinPath(cwd, clean);
    const cmd = createModal === 'dir' ? `mkdir -p ${shellQuote(full)}` : `touch ${shellQuote(full)}`;
    const res = await api.exec(nodeId, cmd);
    toast(res.exit_code === 0 ? `CREATED // ${clean}` : `ERR // ${res.stderr.trim() || 'FAILED'}`);
    setCreateModal(null);
    setNewName('');
    loadDir(cwd, true);
  };

  const handleRename = async () => {
    const clean = renameVal.trim().replace(/\//g, '');
    if (!clean || !renameTarget || clean === renameTarget) {
      setRenameTarget(null);
      return;
    }
    const src = joinPath(cwd, renameTarget);
    const dst = joinPath(cwd, clean);
    const res = await api.exec(nodeId, `mv ${shellQuote(src)} ${shellQuote(dst)}`);
    toast(res.exit_code === 0 ? `RENAMED // ${clean}` : `ERR // ${res.stderr.trim() || 'FAILED'}`);
    setRenameTarget(null);
    loadDir(cwd, true);
  };

  const handleDelete = async (entry: FsEntry) => {
    if (armedDel !== entry.name) {
      setArmedDel(entry.name);
      window.setTimeout(() => setArmedDel((cur) => (cur === entry.name ? null : cur)), 3200);
      return;
    }
    setArmedDel(null);
    const full = joinPath(cwd, entry.name);
    const res = await api.exec(nodeId, `rm -rf ${shellQuote(full)}`);
    toast(res.exit_code === 0 ? `DELETED // ${entry.name}` : `ERR // ${res.stderr.trim() || 'FAILED'}`);
    loadDir(cwd, true);
  };

  const segments = cwd.split('/').filter(Boolean);

  return (
    <section
      className="page-enter space-y-5 relative"
      onDragOver={(e) => {
        e.preventDefault();
        if (nodeId) setDragOver(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false);
      }}
      onDrop={handleDrop}
    >
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <h1 className="text-xl font-extrabold tracking-tight uppercase shrink-0">SFTP</h1>

          {editingPath ? (
            <div className="flex items-center gap-1.5 mono text-xs">
              <input
                autoFocus
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    setEditingPath(false);
                    loadDir(pathInput);
                  } else if (e.key === 'Escape') {
                    setEditingPath(false);
                    setPathInput(cwd);
                  }
                }}
                onBlur={() => setEditingPath(false)}
                className="w-60 sm:w-80 px-2.5 py-1 surface border hairline focus:outline-none focus:border-[var(--accent)] font-bold"
              />
              <button
                type="button"
                onMouseDown={(e) => {
                  e.preventDefault();
                  setEditingPath(false);
                  loadDir(pathInput);
                }}
                className="btn-primary px-2.5 py-1 text-[11px] cursor-pointer"
              >
                GO
              </button>
            </div>
          ) : (
            <div
              onDoubleClick={() => setEditingPath(true)}
              title="Double-click to type path"
              className="flex items-center gap-1 mono text-xs px-2.5 py-1 rounded-lg surface border hairline overflow-x-auto max-w-full"
            >
              <button
                type="button"
                onClick={() => loadDir('/')}
                className="font-extrabold hover:accent cursor-pointer px-1"
              >
                /
              </button>
              {segments.map((seg, idx) => {
                const target = '/' + segments.slice(0, idx + 1).join('/');
                const isLast = idx === segments.length - 1;
                return (
                  <span key={target} className="inline-flex items-center gap-1 shrink-0">
                    {idx > 0 && <span className="ink-muted">/</span>}
                    <button
                      type="button"
                      onClick={() => loadDir(target)}
                      className={`px-1 rounded hover:bg-[var(--surface-alt)] cursor-pointer ${
                        isLast ? 'font-extrabold accent' : 'font-semibold ink-soft'
                      }`}
                    >
                      {seg}
                    </button>
                  </span>
                );
              })}
              <button
                type="button"
                onClick={() => setEditingPath(true)}
                className="ml-1 text-[10px] ink-muted hover:ink px-1 cursor-pointer"
                title="Edit path"
              >
                ✎
              </button>
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 mono text-xs shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) uploadFiles(e.target.files);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            disabled={!nodeId}
            onClick={() => {
              setNewName('');
              setCreateModal('file');
            }}
            className="btn-ghost px-2.5 py-1.5 text-[10px] uppercase inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <FilePlus size={12} /> FILE
          </button>
          <button
            type="button"
            disabled={!nodeId}
            onClick={() => {
              setNewName('');
              setCreateModal('dir');
            }}
            className="btn-ghost px-2.5 py-1.5 text-[10px] uppercase inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <FolderPlus size={12} /> DIR
          </button>
          <button
            type="button"
            disabled={!nodeId || uploading}
            onClick={() => fileInputRef.current?.click()}
            className="btn-accent px-3 py-1.5 text-[10px] uppercase inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Upload size={12} /> {uploading ? 'UPLOADING...' : 'UPLOAD'}
          </button>
          <button
            type="button"
            disabled={!nodeId}
            onClick={() => loadDir(cwd, false)}
            title="Refresh directory"
            className="btn-ghost px-2 py-1.5 text-[10px] cursor-pointer disabled:opacity-40"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {dragOver && (
        <div
          className="fixed inset-6 z-40 rounded-2xl border-2 border-dashed flex items-center justify-center pointer-events-none"
          style={{ borderColor: 'var(--accent)', background: 'var(--accent-soft)' }}
        >
          <div className="panel-card px-6 py-4 mono text-sm font-extrabold uppercase">
            DROP FILES TO UPLOAD → {cwd}
          </div>
        </div>
      )}

      <div className="panel-card overflow-hidden">
        <table className="w-full table-fixed text-left border-collapse mono text-xs">
          <thead>
            <tr className="border-b hairline text-[10px] uppercase ink-muted surface-alt">
              <th className="py-2.5 px-3 font-bold">NAME</th>
              <th className="py-2.5 px-3 font-bold hidden sm:table-cell w-28">PERM</th>
              <th className="py-2.5 px-3 font-bold w-20">SIZE</th>
              <th className="py-2.5 px-3 font-bold hidden md:table-cell w-36">MODIFIED</th>
              <th className="py-2.5 px-3 font-bold text-right w-[210px]">OP</th>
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
                    <span className="skel h-5 w-28 ml-auto" />
                  </td>
                </tr>
              ))
            ) : entries.length === 0 ? (
              <tr>
                <td colSpan={5} className="py-10 text-center ink-muted">
                  EMPTY DIRECTORY — DRAG FILES HERE OR CLICK UPLOAD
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
                  <td className="py-2 px-3 text-right whitespace-nowrap">
                    <div className="inline-flex items-center justify-end gap-1">
                      {!e.isDir && (
                        <>
                          <button
                            type="button"
                            onClick={() => openFile(e.name)}
                            className="btn-ghost w-12 py-0.5 text-center text-[10px] uppercase cursor-pointer"
                          >
                            EDIT
                          </button>
                          <a
                            href={api.downloadUrl(nodeId, joinPath(cwd, e.name))}
                            download={e.name}
                            title="Download file"
                            className="btn-ghost w-7 py-0.5 inline-flex items-center justify-center cursor-pointer"
                          >
                            <Download size={11} />
                          </a>
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setRenameTarget(e.name);
                          setRenameVal(e.name);
                        }}
                        className="btn-ghost w-11 py-0.5 text-center text-[10px] uppercase cursor-pointer"
                      >
                        MV
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDelete(e)}
                        className={`${armedDel === e.name ? 'btn-accent' : 'btn-ghost'} w-13 py-0.5 text-center text-[10px] uppercase cursor-pointer`}
                      >
                        {armedDel === e.name ? 'SURE?' : 'DEL'}
                      </button>
                    </div>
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
              <button
                type="button"
                onClick={() => setEditFile(null)}
                className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
              >
                CANCEL
              </button>
              <button type="button" onClick={saveFile} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
                SAVE
              </button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={!!createModal}
        title={createModal === 'dir' ? 'SFTP // NEW FOLDER' : 'SFTP // NEW FILE'}
        compact
        onClose={() => setCreateModal(null)}
      >
        <div className="space-y-4 mono text-xs">
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">NAME IN {cwd}</label>
            <input
              autoFocus
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
              placeholder={createModal === 'dir' ? 'configs' : '.env'}
              className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setCreateModal(null)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button type="button" onClick={handleCreate} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              CREATE
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={!!renameTarget} title={`RENAME // ${renameTarget || ''}`} compact onClose={() => setRenameTarget(null)}>
        <div className="space-y-4 mono text-xs">
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">NEW NAME</label>
            <input
              autoFocus
              value={renameVal}
              onChange={(e) => setRenameVal(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleRename()}
              className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setRenameTarget(null)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button type="button" onClick={handleRename} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              RENAME
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
