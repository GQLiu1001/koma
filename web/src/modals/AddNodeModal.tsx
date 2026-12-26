import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import type { NodeItem, SshConfigHost } from '../types/koma';

interface AddNodeModalProps {
  open: boolean;
  editNode?: NodeItem | null;
  existingNodes: NodeItem[];
  onClose: () => void;
  onAdded: (node: NodeItem) => void;
  toast: (msg: string) => void;
}

export function AddNodeModal({ open, editNode, existingNodes, onClose, onAdded, toast }: AddNodeModalProps) {
  const [tab, setTab] = useState<'import' | 'manual'>('import');
  const [discovered, setDiscovered] = useState<(SshConfigHost & { checked: boolean })[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [id, setId] = useState('');
  const [host, setHost] = useState('');
  const [user, setUser] = useState('root');
  const [port, setPort] = useState('22');
  const [keyPath, setKeyPath] = useState('~/.ssh/id_ed25519');
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testOut, setTestOut] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTestOut(null);
    if (editNode) {
      setTab('manual');
      setId(editNode.id);
      setHost(editNode.host);
      setUser(editNode.user);
      setPort(String(editNode.port));
      setKeyPath(editNode.key_path);
      return;
    }
    setTab('import');
    setId('');
    setHost('');
    setUser('root');
    setPort('22');
    setKeyPath('~/.ssh/id_ed25519');
    setDiscovering(true);
    api
      .discoverSshConfig()
      .then((list) => setDiscovered(list.map((h) => ({ ...h, checked: true }))))
      .catch(() => setDiscovered([]))
      .finally(() => setDiscovering(false));
  }, [open, editNode]);

  const handleImport = async () => {
    const picked = discovered.filter((h) => h.checked && !existingNodes.some((n) => n.id === h.alias));
    if (!picked.length) {
      toast('SELECT AT LEAST 1 HOST');
      return;
    }
    setBusy(true);
    try {
      let last: NodeItem | null = null;
      for (const h of picked) {
        last = await api.upsertNode({
          id: h.alias,
          host: h.host,
          port: h.port,
          user: h.user,
          key_path: h.identity_file,
          spec: `ssh-config:${h.alias}`,
          overwrite: false,
        });
      }
      if (last) onAdded(last);
      toast(`IMPORTED ${picked.length} NODE(S)`);
      onClose();
    } catch (e) {
      toast('ERR // ' + String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleManualSave = async () => {
    const cleanHost = host.trim();
    const cleanId = id.trim() || cleanHost.replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!cleanId || !cleanHost) {
      toast('ERR // ID & HOST REQUIRED');
      return;
    }
    setBusy(true);
    try {
      const node = await api.upsertNode({
        id: cleanId,
        host: cleanHost,
        port: parseInt(port, 10) || 22,
        user: user.trim() || 'root',
        key_path: keyPath.trim(),
        // If editing an ssh-config node and user manually changed host/port/user, clear ssh-config alias binding
        spec:
          editNode &&
          editNode.spec.startsWith('ssh-config:') &&
          editNode.host === cleanHost &&
          editNode.port === (parseInt(port, 10) || 22) &&
          editNode.user === (user.trim() || 'root')
            ? editNode.spec
            : '',
        overwrite: Boolean(editNode),
      });
      onAdded(node);
      toast(editNode ? `UPDATED // ${node.id.toUpperCase()}` : `ADDED // ${node.id.toUpperCase()}`);
      onClose();
    } catch (e) {
      toast('ERR // ' + String(e));
    } finally {
      setBusy(false);
    }
  };

  // Purely stateless SSH handshake test — NEVER writes to SQLite!
  const handleTest = async () => {
    const cleanHost = host.trim();
    if (!cleanHost) {
      toast('ERR // HOST REQUIRED');
      return;
    }
    setTesting(true);
    setTestOut('Testing SSH handshake (stateless — no changes saved yet)...');
    try {
      const res = await api.testRawNode({
        host: cleanHost,
        port: parseInt(port, 10) || 22,
        user: user.trim() || 'root',
        key_path: keyPath.trim(),
      });
      if (res.ok) {
        setTestOut(`OK · ${res.latency_ms}ms · ${res.hostname} (${res.kernel})`);
      } else {
        setTestOut(`ERR · ${res.error || 'SSH connection failed'}`);
      }
    } catch (e) {
      setTestOut(`ERR · ${String(e)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Modal open={open} title={editNode ? `EDIT NODE // ${editNode.id}` : 'NODE // SSH'} onClose={onClose}>
      <div className="flex flex-col flex-1 min-h-0 gap-4 mono text-xs">
        {!editNode && (
          <div className="shrink-0 inline-flex items-center gap-1 p-1 rounded-lg border hairline surface-alt self-start">
            <button
              type="button"
              onClick={() => setTab('import')}
              className={`${tab === 'import' ? 'btn-primary' : 'seg-off'} w-32 py-1 text-center text-[11px] cursor-pointer`}
            >
              SSH CONFIG
            </button>
            <button
              type="button"
              onClick={() => setTab('manual')}
              className={`${tab === 'manual' ? 'btn-primary' : 'seg-off'} w-32 py-1 text-center text-[11px] cursor-pointer`}
            >
              MANUAL
            </button>
          </div>
        )}

        {tab === 'import' && !editNode ? (
          <div className="sub-anim flex-1 min-h-0 flex flex-col gap-3">
            <div className="flex-1 min-h-0 overflow-y-auto border hairline rounded-xl px-3.5 divide-y divide-[var(--line)]">
              {discovering ? (
                [0, 1, 2, 3].map((i) => (
                  <div key={i} className="py-3 flex items-center gap-3">
                    <span className="skel h-4 w-4 rounded shrink-0" />
                    <div className="space-y-1.5 flex-1">
                      <span className="skel block h-3.5 w-32" />
                      <span className="skel block h-3 w-52" />
                    </div>
                  </div>
                ))
              ) : discovered.length === 0 ? (
                <div className="py-10 text-center ink-muted text-[11px]">NO HOSTS FOUND IN ~/.ssh/config</div>
              ) : (
                discovered.map((h, idx) => {
                  const exists = existingNodes.some((n) => n.id === h.alias);
                  return (
                    <label
                      key={h.alias}
                      className={`py-2.5 flex items-center justify-between gap-2 ${exists ? 'opacity-50' : 'cursor-pointer'}`}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <input
                          type="checkbox"
                          checked={h.checked && !exists}
                          disabled={exists}
                          onChange={(e) => {
                            const next = [...discovered];
                            next[idx] = { ...h, checked: e.target.checked };
                            setDiscovered(next);
                          }}
                        />
                        <div className="min-w-0">
                          <div className="font-extrabold truncate" title={h.alias}>
                            {h.alias} {exists && <span className="text-[10px] ink-muted">(ADDED)</span>}
                          </div>
                          <div className="text-[10px] ink-muted truncate" title={`${h.user}@${h.host}:${h.port}`}>
                            {h.user}@{h.host}:{h.port} · {h.identity_file}
                          </div>
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>
            <div className="shrink-0 flex justify-end gap-2 pt-2 border-t hairline">
              <button type="button" onClick={onClose} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
                CANCEL
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={handleImport}
                className="btn-accent w-28 py-1.5 text-center cursor-pointer"
              >
                {busy ? 'IMPORTING...' : 'IMPORT'}
              </button>
            </div>
          </div>
        ) : (
          <div className="sub-anim flex-1 min-h-0 flex flex-col justify-between gap-3">
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-[10px] font-bold ink-muted block mb-1">NODE ID</label>
                  <input
                    value={id}
                    disabled={!!editNode}
                    onChange={(e) => setId(e.target.value)}
                    placeholder="ali-hz-01"
                    className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)] disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold ink-muted block mb-1">HOST / IP</label>
                  <input
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="1.2.3.4"
                    className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="text-[10px] font-bold ink-muted block mb-1">USER</label>
                  <input
                    value={user}
                    onChange={(e) => setUser(e.target.value)}
                    className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold ink-muted block mb-1">PORT</label>
                  <input
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div>
                  <label className="text-[10px] font-bold ink-muted block mb-1">KEY PATH (OR agent)</label>
                  <input
                    value={keyPath}
                    onChange={(e) => setKeyPath(e.target.value)}
                    placeholder="~/.ssh/id_ed25519 or agent"
                    className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
              </div>
              {testOut && (
                <div
                  className="px-3 py-2 rounded-lg text-[11px] font-bold"
                  style={{
                    background: 'var(--term-bg)',
                    color: testOut.startsWith('OK') ? '#65C466' : 'var(--accent)',
                  }}
                >
                  {testOut}
                </div>
              )}
            </div>
            <div className="shrink-0 flex items-center justify-between gap-2 pt-3 border-t hairline">
              <button
                type="button"
                disabled={testing || busy}
                onClick={handleTest}
                className="btn-ghost px-3 py-1.5 text-center text-[11px] cursor-pointer disabled:opacity-50"
              >
                {testing ? 'TESTING...' : 'TEST SSH'}
              </button>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onClose} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
                  CANCEL
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleManualSave}
                  className="btn-accent w-28 py-1.5 text-center cursor-pointer"
                >
                  {busy ? 'SAVING...' : editNode ? 'SAVE' : 'ADD NODE'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
