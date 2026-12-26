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

function isLocalVmHost(h: SshConfigHost): boolean {
  const idPath = (h.identity_file || '').toLowerCase();
  const alias = h.alias.toLowerCase();
  if (
    idPath.includes('.orbstack/') ||
    idPath.includes('.colima/') ||
    idPath.includes('.lima/') ||
    alias === 'orb' ||
    alias.startsWith('colima') ||
    alias.startsWith('lima-')
  ) {
    return true;
  }
  return h.host === '127.0.0.1' || h.host === 'localhost' || h.host === '::1';
}

function findMatchingExistingNode(h: SshConfigHost, existingNodes: NodeItem[]): NodeItem | undefined {
  return existingNodes.find(
    (n) => n.id === h.alias || (n.host === h.host && n.port === h.port && n.user === h.user),
  );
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
      .then((list) => {
        const enriched = list.map((h) => {
          const already = Boolean(findMatchingExistingNode(h, existingNodes));
          const localVm = isLocalVmHost(h);
          return { ...h, checked: !already && !localVm };
        });
        setDiscovered(enriched);
      })
      .catch(() => setDiscovered([]))
      .finally(() => setDiscovering(false));
  }, [open, editNode]);

  const pickedList = discovered.filter((h) => h.checked && !findMatchingExistingNode(h, existingNodes));

  const handleImport = async () => {
    if (!pickedList.length) {
      toast('Select at least one host to import');
      return;
    }
    setBusy(true);
    try {
      let last: NodeItem | null = null;
      for (const h of pickedList) {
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
      toast(`Imported ${pickedList.length} host${pickedList.length > 1 ? 's' : ''}`);
      onClose();
    } catch (e) {
      toast(`Import failed: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  const resolvePreservedSpec = (cleanHost: string, numPort: number, cleanUser: string): string => {
    if (
      editNode &&
      editNode.spec.startsWith('ssh-config:') &&
      editNode.host === cleanHost &&
      editNode.port === numPort &&
      editNode.user === cleanUser
    ) {
      return editNode.spec;
    }
    return '';
  };

  const handleManualSave = async () => {
    const cleanHost = host.trim();
    const cleanId = id.trim() || cleanHost.replace(/[^a-zA-Z0-9._-]/g, '-');
    if (!cleanId || !cleanHost) {
      toast('Host alias and IP/domain are required');
      return;
    }
    const numPort = parseInt(port, 10) || 22;
    const cleanUser = user.trim() || 'root';
    setBusy(true);
    try {
      const node = await api.upsertNode({
        id: cleanId,
        host: cleanHost,
        port: numPort,
        user: cleanUser,
        key_path: keyPath.trim(),
        spec: resolvePreservedSpec(cleanHost, numPort, cleanUser),
        overwrite: Boolean(editNode),
      });
      onAdded(node);
      toast(editNode ? `Updated ${node.id}` : `Added ${node.id}`);
      onClose();
    } catch (e) {
      toast(`Save failed: ${String(e)}`);
    } finally {
      setBusy(false);
    }
  };

  // Purely stateless SSH handshake test — NEVER mutates SQLite!
  const handleTest = async () => {
    const cleanHost = host.trim();
    if (!cleanHost) {
      toast('Enter a host or IP first');
      return;
    }
    const numPort = parseInt(port, 10) || 22;
    const cleanUser = user.trim() || 'root';
    setTesting(true);
    setTestOut('Testing SSH handshake…');
    try {
      const res = await api.testRawNode({
        host: cleanHost,
        port: numPort,
        user: cleanUser,
        key_path: keyPath.trim(),
        spec: resolvePreservedSpec(cleanHost, numPort, cleanUser),
      });
      if (res.ok) {
        setTestOut(`OK · ${res.latency_ms}ms · ${res.hostname} (${res.kernel})`);
      } else {
        setTestOut(`Failed · ${res.error || 'SSH connection failed'}`);
      }
    } catch (e) {
      setTestOut(`Failed · ${String(e)}`);
    } finally {
      setTesting(false);
    }
  };

  return (
    <Modal
      open={open}
      medium
      title={editNode ? `Edit SSH Host · ${editNode.id}` : 'Add SSH Host'}
      onClose={onClose}
    >
      <div className="space-y-4 text-xs">
        {!editNode && (
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface-alt">
            <button
              type="button"
              onClick={() => setTab('import')}
              className={`${tab === 'import' ? 'btn-primary' : 'seg-off'} px-3.5 py-1 text-center text-xs cursor-pointer`}
            >
              SSH Config
            </button>
            <button
              type="button"
              onClick={() => setTab('manual')}
              className={`${tab === 'manual' ? 'btn-primary' : 'seg-off'} px-3.5 py-1 text-center text-xs cursor-pointer`}
            >
              Manual
            </button>
          </div>
        )}

        {/* Fixed 236px body height across BOTH tabs so switching SSH Config <-> Manual has zero height jump */}
        {tab === 'import' && !editNode ? (
          <div className="space-y-4">
            <div className="h-[236px] overflow-y-auto border hairline rounded-xl divide-y divide-[var(--line)] surface">
              {discovering ? (
                [0, 1, 2].map((i) => (
                  <div key={i} className="px-3.5 py-3 flex items-center gap-3">
                    <span className="skel h-4 w-4 rounded shrink-0" />
                    <div className="space-y-1.5 flex-1">
                      <span className="skel block h-3.5 w-28" />
                      <span className="skel block h-3 w-52" />
                    </div>
                  </div>
                ))
              ) : discovered.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center px-6 space-y-1.5">
                  <div className="font-medium">No hosts found in ~/.ssh/config</div>
                  <div className="ink-muted">Switch to the Manual tab to connect with an IP or domain.</div>
                </div>
              ) : (
                discovered.map((h, idx) => {
                  const matched = findMatchingExistingNode(h, existingNodes);
                  const exists = Boolean(matched);
                  const localVm = isLocalVmHost(h);

                  return (
                    <label
                      key={h.alias}
                      className={`px-3.5 py-3 flex items-center justify-between gap-3 transition-colors ${
                        exists ? 'opacity-55 cursor-default' : 'hover:bg-[var(--surface-alt)] cursor-pointer'
                      }`}
                    >
                      <div className="flex items-center gap-3 min-w-0">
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
                          <div className="flex items-center gap-2">
                            <span className="font-semibold mono truncate" title={h.alias}>
                              {h.alias}
                            </span>
                            {matched && (
                              <span className="px-1.5 py-0.5 rounded bg-ok-soft text-[10px] font-medium shrink-0">
                                {matched.id === h.alias ? 'Added' : `Added as ${matched.id}`}
                              </span>
                            )}
                            {!matched && localVm && (
                              <span className="px-1.5 py-0.5 rounded surface-alt border hairline text-[10px] ink-muted shrink-0">
                                Local VM
                              </span>
                            )}
                          </div>
                          <div
                            className="mono text-[11px] ink-muted truncate mt-0.5"
                            title={`${h.user}@${h.host}:${h.port} · ${h.identity_file}`}
                          >
                            {h.user}@{h.host}:{h.port} · {h.identity_file}
                          </div>
                        </div>
                      </div>
                    </label>
                  );
                })
              )}
            </div>

            <div className="h-10 flex items-center justify-between gap-2 pt-2 border-t hairline">
              <span className="text-[11px] ink-muted">
                {pickedList.length > 0
                  ? `${pickedList.length} host${pickedList.length > 1 ? 's' : ''} selected`
                  : 'All remote hosts already added — or switch to Manual'}
              </span>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onClose} className="btn-ghost px-3 py-1.5 cursor-pointer">
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy || pickedList.length === 0}
                  onClick={handleImport}
                  className="btn-accent px-4 py-1.5 cursor-pointer disabled:opacity-40"
                >
                  {busy ? 'Importing…' : pickedList.length > 0 ? `Import (${pickedList.length})` : 'Import'}
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="h-[236px] flex flex-col justify-between">
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[11px] font-medium ink-muted block mb-1">Alias / Name</label>
                    <input
                      value={id}
                      disabled={!!editNode}
                      onChange={(e) => setId(e.target.value)}
                      placeholder="prod-hz-01"
                      className="w-full px-3 py-2 rounded-lg mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)] disabled:opacity-60"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium ink-muted block mb-1">Host / IP</label>
                    <input
                      value={host}
                      onChange={(e) => setHost(e.target.value)}
                      placeholder="203.0.113.10"
                      className="w-full px-3 py-2 rounded-lg mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label className="text-[11px] font-medium ink-muted block mb-1">User</label>
                    <input
                      value={user}
                      onChange={(e) => setUser(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium ink-muted block mb-1">Port</label>
                    <input
                      value={port}
                      onChange={(e) => setPort(e.target.value)}
                      className="w-full px-3 py-2 rounded-lg mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-medium ink-muted block mb-1">Private Key</label>
                    <input
                      value={keyPath}
                      onChange={(e) => setKeyPath(e.target.value)}
                      placeholder="~/.ssh/id_ed25519"
                      className="w-full px-3 py-2 rounded-lg mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                </div>
              </div>

              <div
                className="h-9 px-3 rounded-lg mono text-[11px] flex items-center truncate border hairline"
                style={{
                  background: testOut ? 'var(--term-bg)' : 'var(--surface-alt)',
                  color: !testOut
                    ? 'var(--ink-muted)'
                    : testOut.startsWith('OK')
                      ? '#65C466'
                      : 'var(--accent)',
                }}
              >
                {testOut || 'Click Test Connection to verify SSH handshake before saving'}
              </div>
            </div>

            <div className="h-10 flex items-center justify-between gap-2 pt-2 border-t hairline">
              <button
                type="button"
                disabled={testing || busy}
                onClick={handleTest}
                className="btn-ghost px-3 py-1.5 cursor-pointer disabled:opacity-50"
              >
                {testing ? 'Testing…' : 'Test Connection'}
              </button>
              <div className="flex items-center gap-2">
                <button type="button" onClick={onClose} className="btn-ghost px-3 py-1.5 cursor-pointer">
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleManualSave}
                  className="btn-accent px-4 py-1.5 cursor-pointer"
                >
                  {busy ? 'Saving…' : editNode ? 'Save Changes' : 'Add Host'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
