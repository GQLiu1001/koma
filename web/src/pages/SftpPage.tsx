import { useEffect, useRef, useState, type DragEvent } from 'react';
import { Download, FilePlus, FileText, Folder, FolderPlus, RefreshCw, Upload } from 'lucide-react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { nodeSignature, nodeTargetFingerprint, type NodeItem, type SftpEntry } from '../types/koma';

interface SftpPageProps {
  node: NodeItem | null;
  toast: (msg: string) => void;
}

const sftpCache = new Map<string, { entries: SftpEntry[]; truncated: boolean }>();
const sftpCwdCache = new Map<string, string>();

export function clearSftpCache() {
  sftpCache.clear();
  sftpCwdCache.clear();
}

function shellQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function SftpPage({ node, toast }: SftpPageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);

  const initialCwd = (sig && sftpCwdCache.get(sig)) || '/root';
  const initialHit = sig ? sftpCache.get(`${sig}:${initialCwd}`) : undefined;

  const [boundSig, setBoundSig] = useState(sig);
  const [cwd, setCwd] = useState(initialCwd);
  const [pathInput, setPathInput] = useState(initialCwd);
  const [editingPath, setEditingPath] = useState(false);
  const [entries, setEntries] = useState<SftpEntry[]>(initialHit?.entries ?? []);
  const [truncated, setTruncated] = useState(initialHit?.truncated ?? false);
  const [loading, setLoading] = useState(Boolean(nodeId && !initialHit));
  const [uploading, setUploading] = useState(false);
  const [savingFile, setSavingFile] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [armedDelKey, setArmedDelKey] = useState<string | null>(null);

  const [editFile, setEditFile] = useState<{
    opNode: NodeItem;
    nodeId: string;
    nodeSig: string;
    nodeTarget: string;
    nodeLabel: string;
    path: string;
    resolvedPath?: string;
    content: string;
    loading?: boolean;
  } | null>(null);
  const [createModal, setCreateModal] = useState<{
    kind: 'file' | 'dir';
    opNode: NodeItem;
    nodeId: string;
    nodeSig: string;
    nodeTarget: string;
    nodeLabel: string;
    cwd: string;
  } | null>(null);
  const [newName, setNewName] = useState('');
  const [renameTarget, setRenameTarget] = useState<{
    name: string;
    opNode: NodeItem;
    nodeId: string;
    nodeSig: string;
    nodeTarget: string;
    nodeLabel: string;
    cwd: string;
    confirmOverwrite: boolean;
    serverDetectedCollision: boolean;
  } | null>(null);
  const [renameVal, setRenameVal] = useState('');

  if (boundSig !== sig) {
    setBoundSig(sig);
    setCwd(initialCwd);
    setPathInput(initialCwd);
    setEditingPath(false);
    setEntries(initialHit?.entries ?? []);
    setTruncated(initialHit?.truncated ?? false);
    setLoading(Boolean(nodeId && !initialHit));
    setArmedDelKey(null);
    setEditFile(null);
    setCreateModal(null);
    setRenameTarget(null);
  }

  const fileInputRef = useRef<HTMLInputElement>(null);
  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;
  const reqIdRef = useRef(0);

  const joinPath = (base: string, name: string) =>
    base === '/' ? `/${name}` : `${base.replace(/\/$/, '')}/${name}`;

  const loadDir = async (dir = cwd, silent = false, targetNode: NodeItem | null = node) => {
    if (!targetNode) return;
    const reqSig = nodeSignature(targetNode);
    // P0-09: Guard BEFORE mutating cwd/pathInput/entries so late post-mutation reloads from Host A never overwrite Host B!
    if (activeSigRef.current !== reqSig) return;
    const reqNodeId = targetNode.id;
    const reqId = ++reqIdRef.current;

    const clean = dir.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
    const cacheKey = `${reqSig}:${clean}`;
    setCwd(clean);
    setPathInput(clean);
    setArmedDelKey(null);
    sftpCwdCache.set(reqSig, clean);

    const hit = sftpCache.get(cacheKey);
    if (hit) {
      setEntries(hit.entries);
      setTruncated(hit.truncated);
      if (!silent) setLoading(false);
    } else if (!silent) {
      setLoading(true);
    }

    try {
      const resp = await api.sftpList(reqNodeId, clean);
      if (activeSigRef.current !== reqSig || reqIdRef.current !== reqId) return;
      sftpCache.set(`${reqSig}:${resp.cwd}`, { entries: resp.entries, truncated: resp.truncated });
      sftpCache.set(cacheKey, { entries: resp.entries, truncated: resp.truncated });
      setCwd(resp.cwd);
      setPathInput(resp.cwd);
      sftpCwdCache.set(reqSig, resp.cwd);
      setEntries(resp.entries);
      setTruncated(resp.truncated);
    } catch (e) {
      if (activeSigRef.current !== reqSig || reqIdRef.current !== reqId) return;
      if (!silent) toast(`ERR // ${String(e)}`);
      if (!hit) {
        setEntries([]);
        setTruncated(false);
      }
    } finally {
      if (activeSigRef.current === reqSig && reqIdRef.current === reqId) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    setArmedDelKey(null);
    if (!node) {
      setEntries([]);
      setTruncated(false);
      setLoading(false);
      return;
    }
    const target = sftpCwdCache.get(sig) || '/root';
    const hit = sftpCache.get(`${sig}:${target}`);
    setCwd(target);
    setPathInput(target);
    if (hit) {
      setEntries(hit.entries);
      setTruncated(hit.truncated);
      setLoading(false);
      loadDir(target, true);
    } else {
      setEntries([]);
      setTruncated(false);
      setLoading(true);
      loadDir(target, false);
    }
  }, [sig]);

  const openFile = async (name: string) => {
    if (!node) return;
    const reqSig = sig;
    const reqNode = node;
    const reqTarget = nodeTargetFingerprint(reqNode);
    const full = joinPath(cwd, name);
    const label = `${reqNode.id} (${reqTarget})`;
    setEditFile({
      opNode: reqNode,
      nodeId: reqNode.id,
      nodeSig: reqSig,
      nodeTarget: reqTarget,
      nodeLabel: label,
      path: full,
      content: '',
      loading: true,
    });
    try {
      const res = await api.sftpRead(reqNode.id, full);
      if (activeSigRef.current !== reqSig) return;
      setEditFile((cur) =>
        cur && cur.nodeSig === reqSig && cur.path === full
          ? {
              opNode: reqNode,
              nodeId: reqNode.id,
              nodeSig: reqSig,
              nodeTarget: reqTarget,
              nodeLabel: label,
              path: res.path,
              resolvedPath: res.resolved_path || res.path,
              content: res.content,
              loading: false,
            }
          : cur,
      );
    } catch (e) {
      setEditFile(null);
      toast(`Failed to read file: ${String(e)}`);
    }
  };

  const saveFile = async () => {
    if (!editFile || savingFile) return;
    // Verify target node wasn't modified to point to a different IP while editor was open
    if (node && node.id === editFile.nodeId && sig !== editFile.nodeSig) {
      toast('ERR // NODE HOST CHANGED — CLOSE & REOPEN FILE TO PREVENT CROSS-HOST WRITE');
      return;
    }
    setSavingFile(true);
    const blob = new File([editFile.content], 'edit', { type: 'text/plain' });
    const savedOpNode = editFile.opNode;
    const savedDir = editFile.path.replace(/\/[^/]+$/, '') || '/';
    try {
      await api.uploadFile(
        editFile.nodeId,
        editFile.path,
        blob,
        editFile.nodeTarget,
        editFile.resolvedPath,
      );
      toast(`SAVED // ${editFile.nodeId}:${editFile.path}`);
      setEditFile(null);
      if (activeSigRef.current === editFile.nodeSig) {
        loadDir(savedDir, true, savedOpNode);
      }
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    } finally {
      setSavingFile(false);
    }
  };

  const uploadFiles = async (files: FileList | File[]) => {
    if (!node || !files.length) return;
    const opNode = node;
    const targetNodeId = opNode.id;
    const targetSig = sig;
    const targetFp = nodeTargetFingerprint(opNode);
    const targetCwd = cwd;
    setUploading(true);
    let ok = 0;
    try {
      for (const f of Array.from(files)) {
        const dest = joinPath(targetCwd, f.name);
        await api.uploadFile(targetNodeId, dest, f, targetFp);
        ok += 1;
      }
      toast(`UPLOADED ${ok} FILE(S) → ${targetNodeId}:${targetCwd}`);
      if (activeSigRef.current === targetSig) {
        await loadDir(targetCwd, true, opNode);
      }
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
    if (!node || node.id !== createModal.nodeId || sig !== createModal.nodeSig) {
      toast('Target host changed — operation cancelled');
      setCreateModal(null);
      return;
    }
    const opNode = createModal.opNode;
    const full = joinPath(createModal.cwd, clean);
    const cmd = createModal.kind === 'dir' ? `mkdir -p ${shellQuote(full)}` : `touch ${shellQuote(full)}`;
    const res = await api.exec(createModal.nodeId, cmd, createModal.nodeTarget);
    toast(res.exit_code === 0 ? `CREATED // ${clean}` : `ERR // ${res.stderr.trim() || 'FAILED'}`);
    const targetCwd = createModal.cwd;
    setCreateModal(null);
    setNewName('');
    loadDir(targetCwd, true, opNode);
  };

  const handleRename = async () => {
    const clean = renameVal.replace(/\//g, '');
    if (!clean.trim() || !renameTarget || clean === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    if (!node || node.id !== renameTarget.nodeId || sig !== renameTarget.nodeSig) {
      toast('Target host changed — rename cancelled');
      setRenameTarget(null);
      return;
    }
    const opNode = renameTarget.opNode;
    const src = joinPath(renameTarget.cwd, renameTarget.name);
    const dst = joinPath(renameTarget.cwd, clean);
    const localCollision = entries.some((e) => e.name === clean && e.name !== renameTarget.name);
    if ((localCollision || renameTarget.serverDetectedCollision) && !renameTarget.confirmOverwrite) {
      toast(`'${clean}' already exists — confirm overwrite first`);
      return;
    }
    // P1-03: Check destination existence on the server unless user explicitly confirmed overwrite!
    const mvCmd = renameTarget.confirmOverwrite
      ? `mv -f -- ${shellQuote(src)} ${shellQuote(dst)}`
      : `if [ -e ${shellQuote(dst)} ] || [ -L ${shellQuote(dst)} ]; then echo 'ERR_DST_EXISTS' >&2; exit 25; fi && mv -- ${shellQuote(src)} ${shellQuote(dst)}`;
    const res = await api.exec(renameTarget.nodeId, mvCmd, renameTarget.nodeTarget);
    if (res.exit_code === 25 || res.stderr.includes('ERR_DST_EXISTS')) {
      setRenameTarget((cur) => (cur ? { ...cur, serverDetectedCollision: true } : cur));
      toast(`'${clean}' already exists on server — check overwrite confirmation to replace it`);
      return;
    }
    toast(res.exit_code === 0 ? `RENAMED // ${clean}` : `ERR // ${res.stderr.trim() || 'FAILED'}`);
    const targetCwd = renameTarget.cwd;
    setRenameTarget(null);
    loadDir(targetCwd, true, opNode);
  };

  const handleDelete = async (entry: SftpEntry) => {
    if (!node) return;
    const opNode = node;
    const opCwd = cwd;
    const delKey = `${sig}:${opCwd}:${entry.name}`;
    if (armedDelKey !== delKey) {
      setArmedDelKey(delKey);
      window.setTimeout(() => setArmedDelKey((cur) => (cur === delKey ? null : cur)), 3200);
      return;
    }
    setArmedDelKey(null);
    const full = joinPath(opCwd, entry.name);
    const res = await api.exec(opNode.id, `rm -rf -- ${shellQuote(full)}`, nodeTargetFingerprint(opNode));
    toast(res.exit_code === 0 ? `DELETED // ${entry.name}` : `ERR // ${res.stderr.trim() || 'FAILED'}`);
    loadDir(opCwd, true, opNode);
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
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          <h1 className="text-lg font-bold tracking-tight shrink-0">SFTP</h1>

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
            disabled={!node}
            onClick={() => {
              if (!node) return;
              const fp = nodeTargetFingerprint(node);
              setNewName('');
              setCreateModal({
                kind: 'file',
                opNode: node,
                nodeId: node.id,
                nodeSig: sig,
                nodeTarget: fp,
                nodeLabel: `${node.id} (${fp})`,
                cwd,
              });
            }}
            className="btn-ghost px-2.5 py-1.5 text-[10px] uppercase inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
          >
            <FilePlus size={12} /> FILE
          </button>
          <button
            type="button"
            disabled={!node}
            onClick={() => {
              if (!node) return;
              const fp = nodeTargetFingerprint(node);
              setNewName('');
              setCreateModal({
                kind: 'dir',
                opNode: node,
                nodeId: node.id,
                nodeSig: sig,
                nodeTarget: fp,
                nodeLabel: `${node.id} (${fp})`,
                cwd,
              });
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

      {truncated && (
        <div className="panel-card px-4 py-2 mono text-[11px] accent font-bold">
          SHOWING FIRST 2,000 ITEMS IN {cwd} — NAVIGATE INTO SUBFOLDERS FOR LARGE DIRECTORIES
        </div>
      )}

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
              entries.map((e) => {
                const delKey = `${sig}:${cwd}:${e.name}`;
                const armed = armedDelKey === delKey;
                return (
                  <tr key={e.name} className="hover:bg-[var(--surface-alt)]">
                    <td className="py-2 px-3 font-bold overflow-hidden">
                      <button
                        type="button"
                        onClick={() => (e.is_dir ? loadDir(joinPath(cwd, e.name)) : openFile(e.name))}
                        className="inline-flex items-center gap-2 max-w-full cursor-pointer hover:underline"
                      >
                        {e.is_dir ? (
                          <Folder size={14} className="accent shrink-0" />
                        ) : (
                          <FileText size={14} className="ink-muted shrink-0" />
                        )}
                        <span className="truncate whitespace-pre" title={e.name}>
                          {e.name}
                        </span>
                        {e.is_symlink && (
                          <span
                            className="text-[10px] font-normal ink-muted truncate max-w-36"
                            title={`-> ${e.link_target}`}
                          >
                            → {e.link_target}
                          </span>
                        )}
                      </button>
                    </td>
                    <td className="py-2 px-3 ink-muted hidden sm:table-cell">{e.perm}</td>
                    <td className="py-2 px-3 ink-soft">{e.size_human}</td>
                    <td className="py-2 px-3 ink-muted hidden md:table-cell">{e.modified}</td>
                    <td className="py-2 px-3 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1">
                        {!e.is_dir && (
                          <>
                            <button
                              type="button"
                              onClick={() => openFile(e.name)}
                              className="btn-ghost w-12 py-0.5 text-center text-[10px] uppercase cursor-pointer"
                            >
                              EDIT
                            </button>
                            <a
                              href={api.downloadUrl(
                                nodeId,
                                joinPath(cwd, e.name),
                                node ? nodeTargetFingerprint(node) : undefined,
                              )}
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
                            if (!node) return;
                            const fp = nodeTargetFingerprint(node);
                            setRenameTarget({
                              name: e.name,
                              opNode: node,
                              nodeId: node.id,
                              nodeSig: sig,
                              nodeTarget: fp,
                              nodeLabel: `${node.id} (${fp})`,
                              cwd,
                              confirmOverwrite: false,
                              serverDetectedCollision: false,
                            });
                            setRenameVal(e.name);
                          }}
                          className="btn-ghost w-11 py-0.5 text-center text-[10px] uppercase cursor-pointer"
                        >
                          MV
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDelete(e)}
                          className={`${armed ? 'btn-accent' : 'btn-ghost'} w-13 py-0.5 text-center text-[10px] uppercase cursor-pointer`}
                        >
                          {armed ? 'SURE?' : 'DEL'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={!!editFile}
        title={editFile ? `Edit · ${editFile.nodeLabel} · ${editFile.path}` : 'Edit'}
        onClose={() => {
          if (!savingFile) setEditFile(null);
        }}
      >
        {editFile && (
          <div className="flex flex-col flex-1 min-h-0 gap-3 mono text-xs">
            {editFile.loading ? (
              <div className="flex-1 w-full p-4 rounded-lg surface-alt border hairline space-y-2.5 overflow-hidden">
                {[65, 82, 50, 74, 42, 68, 58, 79].map((w, idx) => (
                  <span key={idx} className="skel block h-3" style={{ width: `${w}%` }} />
                ))}
              </div>
            ) : (
              <textarea
                value={editFile.content}
                readOnly={savingFile}
                onChange={(e) => {
                  if (!savingFile) setEditFile({ ...editFile, content: e.target.value });
                }}
                className="flex-1 w-full p-3 surface-alt border hairline focus:outline-none focus:border-[var(--accent)] resize-none read-only:opacity-70"
              />
            )}
            <div className="shrink-0 flex items-center justify-between gap-2 pt-2 border-t hairline">
              <span className="text-[10px] ink-muted truncate" title={editFile.nodeLabel}>
                TARGET: {editFile.nodeLabel}
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={savingFile}
                  onClick={() => setEditFile(null)}
                  className="btn-ghost w-20 py-1.5 text-center cursor-pointer disabled:opacity-50"
                >
                  CANCEL
                </button>
                <button
                  type="button"
                  disabled={savingFile || Boolean(editFile.loading)}
                  onClick={saveFile}
                  className="btn-accent w-28 py-1.5 text-center cursor-pointer disabled:opacity-50"
                >
                  {savingFile ? 'SAVING...' : 'SAVE'}
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        open={!!createModal}
        title={createModal?.kind === 'dir' ? 'SFTP // NEW FOLDER' : 'SFTP // NEW FILE'}
        compact
        onClose={() => setCreateModal(null)}
      >
        {createModal && (
          <div className="space-y-4 mono text-xs">
            <div className="p-2 rounded-lg surface-alt border hairline text-[11px] ink-soft truncate">
              TARGET: <b>{createModal.nodeLabel}</b> · {createModal.cwd}
            </div>
            <div>
              <label className="text-[10px] font-bold ink-muted block mb-1">NAME IN {createModal.cwd}</label>
              <input
                autoFocus
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && handleCreate()}
                placeholder={createModal.kind === 'dir' ? 'configs' : '.env'}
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
        )}
      </Modal>

      <Modal
        open={!!renameTarget}
        title={`RENAME // ${renameTarget?.name || ''}`}
        compact
        onClose={() => setRenameTarget(null)}
      >
        {renameTarget && (() => {
          const cleanCandidate = renameVal.replace(/\//g, '');
          const collides =
            Boolean(cleanCandidate.trim() && cleanCandidate !== renameTarget.name && entries.some((e) => e.name === cleanCandidate)) ||
            renameTarget.serverDetectedCollision;
          return (
            <div className="space-y-4 mono text-xs">
              <div className="p-2 rounded-lg surface-alt border hairline text-[11px] ink-soft truncate">
                TARGET: <b>{renameTarget.nodeLabel}</b> · {renameTarget.cwd}
              </div>
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">NEW NAME</label>
                <input
                  autoFocus
                  value={renameVal}
                  onChange={(e) => {
                    setRenameVal(e.target.value);
                    setRenameTarget({
                      ...renameTarget,
                      confirmOverwrite: false,
                      serverDetectedCollision: false,
                    });
                  }}
                  onKeyDown={(e) => e.key === 'Enter' && handleRename()}
                  className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              {collides && (
                <label className="p-2.5 rounded-lg bg-accent-soft border border-[var(--accent)] flex items-start gap-2 text-[11px] font-bold cursor-pointer">
                  <input
                    type="checkbox"
                    checked={renameTarget.confirmOverwrite}
                    onChange={(e) =>
                      setRenameTarget({ ...renameTarget, confirmOverwrite: e.target.checked })
                    }
                    className="mt-0.5"
                  />
                  <span>
                    Destination <code>{cleanCandidate}</code> already exists — overwrite existing file
                  </span>
                </label>
              )}
              <div className="flex justify-end gap-2 pt-3 border-t hairline">
                <button
                  type="button"
                  onClick={() => setRenameTarget(null)}
                  className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
                >
                  CANCEL
                </button>
                <button
                  type="button"
                  disabled={collides && !renameTarget.confirmOverwrite}
                  onClick={handleRename}
                  className="btn-accent w-24 py-1.5 text-center cursor-pointer disabled:opacity-45"
                >
                  RENAME
                </button>
              </div>
            </div>
          );
        })()}
      </Modal>
    </section>
  );
}
