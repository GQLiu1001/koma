import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import type { AiApproval, AiAuditEntry, AiConfigPublic } from '../types/koma';

interface AiOpsModalProps {
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  toast: (msg: string) => void;
}

const STDIO_BIN_PATH = '/Applications/KOMA.app/Contents/MacOS/koma-bin';

export function AiOpsModal({ open, onClose, onChanged, toast }: AiOpsModalProps) {
  const [tab, setTab] = useState<'mcp' | 'approvals' | 'audit'>('mcp');
  const [cfg, setCfg] = useState<AiConfigPublic>({ policy: 'approve_writes', token_masked: '••••••••••••' });
  const [revealedToken, setRevealedToken] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<AiApproval[]>([]);
  const [audit, setAudit] = useState<AiAuditEntry[]>([]);
  const [expandedAudit, setExpandedAudit] = useState<string | null>(null);
  const [client, setClient] = useState<'claude' | 'cursor' | 'antigravity'>('claude');
  const [showToken, setShowToken] = useState(false);

  const endpoint = `${window.location.origin}/mcp`;

  const load = async () => {
    try {
      const [c, p, a] = await Promise.all([api.getAiConfig(), api.listApprovals(), api.listAudit(50)]);
      setCfg(c);
      setApprovals(p);
      setAudit(a);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    if (!open) {
      setShowToken(false);
      setRevealedToken(null);
      return;
    }
    load();
  }, [open, tab]);

  const getRealToken = async (): Promise<string> => {
    if (revealedToken) return revealedToken;
    const res = await api.revealAiToken();
    setRevealedToken(res.token);
    return res.token;
  };

  const handleToggleShowToken = async () => {
    if (showToken) {
      setShowToken(false);
      return;
    }
    try {
      await getRealToken();
      setShowToken(true);
    } catch {
      toast('ERR // FAILED TO REVEAL TOKEN');
    }
  };

  const copyText = async (txt: string, label: string) => {
    if (!navigator.clipboard?.writeText) {
      toast('ERR // CLIPBOARD API UNAVAILABLE');
      return;
    }
    try {
      await navigator.clipboard.writeText(txt);
      toast('COPIED // ' + label);
    } catch {
      toast('ERR // CLIPBOARD PERMISSION DENIED');
    }
  };

  const buildSnippet = (tok: string) => {
    if (client === 'claude') {
      return JSON.stringify(
        {
          mcpServers: {
            koma: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${tok}` } },
          },
        },
        null,
        2,
      );
    }
    if (client === 'cursor') {
      return JSON.stringify(
        {
          mcpServers: {
            koma: {
              command: STDIO_BIN_PATH,
              args: ['mcp'],
              env: { KOMA_TOKEN: tok },
            },
          },
        },
        null,
        2,
      );
    }
    return JSON.stringify(
      { mcpServers: { koma: { serverUrl: endpoint, headers: { Authorization: `Bearer ${tok}` } } } },
      null,
      2,
    );
  };

  const displayToken = showToken && revealedToken ? revealedToken : cfg.token_masked;
  const displaySnippet = buildSnippet(displayToken);

  const handleCopyToken = async () => {
    try {
      const tok = await getRealToken();
      await copyText(tok, 'MCP TOKEN');
    } catch {
      toast('ERR // FAILED TO READ TOKEN');
    }
  };

  const handleCopyJson = async () => {
    try {
      const tok = await getRealToken();
      await copyText(buildSnippet(tok), 'MCP CONFIG JSON');
    } catch {
      toast('ERR // FAILED TO READ TOKEN');
    }
  };

  const handlePolicy = async (policy: string) => {
    const next = await api.setAiPolicy(policy);
    setCfg(next);
    onChanged();
    toast('AI POLICY // ' + next.policy.toUpperCase());
  };

  const handleRotate = async () => {
    const next = await api.rotateAiToken();
    setCfg({ policy: next.policy, token_masked: next.token_masked });
    setRevealedToken(showToken ? next.token : null);
    toast('MCP TOKEN ROTATED');
  };

  const handleResolve = async (id: string, approve: boolean) => {
    try {
      const entry = await api.resolveApproval(id, approve);
      await load();
      onChanged();
      if (!approve) {
        toast('REJECTED');
      } else if (entry.status === 'EXECUTED') {
        toast('APPROVED & EXECUTED');
      } else {
        toast(`ERR // ${entry.status}: ${(entry.output || '').slice(0, 60)}`);
      }
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    }
  };

  const flexTabs = tab === 'approvals' || tab === 'audit';

  return (
    <Modal open={open} title="AI // OPS CHANNEL" onClose={onClose}>
      <div className="flex flex-col flex-1 min-h-0 gap-3.5 mono text-xs">
        <div className="shrink-0 grid grid-cols-3 gap-1 p-1 rounded-lg border hairline surface-alt w-full">
          <button
            type="button"
            onClick={() => setTab('mcp')}
            className={`${tab === 'mcp' ? 'btn-primary' : 'seg-off'} w-full py-1.5 text-center text-[11px] cursor-pointer`}
          >
            MCP
          </button>
          <button
            type="button"
            onClick={() => setTab('approvals')}
            className={`${tab === 'approvals' ? 'btn-primary' : 'seg-off'} w-full py-1.5 text-center text-[11px] cursor-pointer`}
          >
            APPROVALS ({approvals.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`${tab === 'audit' ? 'btn-primary' : 'seg-off'} w-full py-1.5 text-center text-[11px] cursor-pointer`}
          >
            AUDIT ({audit.length})
          </button>
        </div>

        <div
          className={
            flexTabs
              ? 'sub-anim flex flex-col flex-1 min-h-0 gap-3'
              : 'sub-anim flex-1 overflow-y-auto space-y-3 min-h-0 pr-1'
          }
        >
          {tab === 'mcp' && (
            <>
              <div className="p-3 rounded-xl surface-alt border hairline space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className={cfg.policy === 'disabled' ? 'dot-off' : 'dot-live'} />
                    <span className="font-extrabold">MCP GATEWAY</span>
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-accent-soft">LIVE</span>
                  </div>
                  <div className="inline-flex items-center gap-1 p-0.5 rounded-lg border hairline surface">
                    {(
                      [
                        ['read_only', 'READ ONLY'],
                        ['approve_writes', 'APPROVE L1'],
                        ['disabled', 'OFF'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => handlePolicy(k)}
                        className={`${cfg.policy === k ? 'btn-primary' : 'seg-off'} w-24 py-1 text-center text-[10px] cursor-pointer`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  <div className="px-2.5 py-1.5 rounded-lg surface border hairline flex items-center justify-between gap-2 min-w-0">
                    <span className="truncate" title={endpoint}>
                      <b>HTTP</b> {endpoint}
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText(endpoint, 'MCP URL')}
                      className="accent font-bold text-[10px] shrink-0 cursor-pointer"
                    >
                      COPY
                    </button>
                  </div>
                  <div className="px-2.5 py-1.5 rounded-lg surface border hairline flex items-center justify-between gap-2 min-w-0">
                    <span className="truncate" title={`${STDIO_BIN_PATH} mcp`}>
                      <b>STDIO</b> {STDIO_BIN_PATH} mcp
                    </span>
                    <button
                      type="button"
                      onClick={() => copyText(`${STDIO_BIN_PATH} mcp`, 'STDIO CMD')}
                      className="accent font-bold text-[10px] shrink-0 cursor-pointer"
                    >
                      COPY
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    readOnly
                    value={displayToken}
                    className="flex-1 px-2.5 py-1.5 text-[11px] surface border hairline"
                  />
                  <button
                    type="button"
                    onClick={handleToggleShowToken}
                    className="btn-ghost w-14 py-1.5 text-center text-[10px] cursor-pointer"
                  >
                    {showToken ? 'HIDE' : 'SHOW'}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyToken}
                    className="btn-ghost w-14 py-1.5 text-center text-[10px] cursor-pointer"
                  >
                    COPY
                  </button>
                  <button
                    type="button"
                    onClick={handleRotate}
                    className="btn-ghost w-16 py-1.5 text-center text-[10px] cursor-pointer"
                  >
                    ROTATE
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex gap-1">
                    {(
                      [
                        ['claude', 'CLAUDE CODE'],
                        ['cursor', 'CURSOR'],
                        ['antigravity', 'ANTIGRAVITY'],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setClient(k)}
                        className={`${client === k ? 'btn-primary' : 'btn-ghost'} px-2.5 py-1 text-center text-[10px] cursor-pointer`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={handleCopyJson}
                    className="btn-accent w-24 py-1 text-center text-[10px] cursor-pointer"
                  >
                    COPY JSON
                  </button>
                </div>
                <pre
                  className="p-2.5 h-44 rounded-lg text-[10px] leading-4 overflow-auto"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  {displaySnippet}
                </pre>
              </div>
            </>
          )}

          {tab === 'approvals' && (
            <div className="flex-1 min-h-0 overflow-y-auto space-y-2.5 pr-1">
              {approvals.length === 0 ? (
                <div className="border hairline rounded-xl py-10 text-center ink-muted text-[11px]">
                  NO PENDING AI APPROVALS
                </div>
              ) : (
                approvals.map((a) => (
                  <div key={a.id} className="p-3.5 rounded-xl border strong-border surface space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-accent shrink-0">
                          {a.tier}
                        </span>
                        <span className="font-extrabold truncate" title={a.tool}>
                          {a.tool}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded surface-alt border hairline shrink-0">
                          {a.agent}
                        </span>
                        <span className="text-[10px] font-bold accent shrink-0">
                          {a.node}
                          {a.node_target ? ` (${a.node_target})` : ''}
                        </span>
                      </div>
                      <span className="text-[10px] ink-muted shrink-0">{a.time}</span>
                    </div>
                    <pre
                      className="px-2.5 py-2 rounded-lg text-[11px] leading-5 whitespace-pre-wrap break-words overflow-x-auto"
                      style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                    >
                      $ {a.cmd}
                    </pre>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] ink-muted truncate" title={a.reason}>
                        REASON: {a.reason}
                      </span>
                      <div className="inline-flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          onClick={() => handleResolve(a.id, false)}
                          className="btn-ghost w-20 py-1 text-center text-[10px] cursor-pointer"
                        >
                          REJECT
                        </button>
                        <button
                          type="button"
                          onClick={() => handleResolve(a.id, true)}
                          className="btn-accent w-20 py-1 text-center text-[10px] cursor-pointer"
                        >
                          APPROVE
                        </button>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {tab === 'audit' && (
            <div className="flex-1 min-h-0 border hairline rounded-xl divide-y divide-[var(--line)] overflow-y-auto">
              {audit.length === 0 ? (
                <div className="py-10 text-center ink-muted text-[11px]">NO AUDIT ENTRIES YET</div>
              ) : (
                audit.map((e) => {
                  const isErr = e.status !== 'OK' && e.status !== 'EXECUTED';
                  const openOut = expandedAudit === e.id;
                  return (
                    <div key={e.id} className="px-3.5 py-2.5 space-y-1.5">
                      <div className="flex items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`${
                                isErr ? 'dot-off' : e.tier === 'L1' ? 'dot-live' : 'dot-ok'
                              } shrink-0`}
                            />
                            <span className="font-extrabold truncate" title={e.tool}>
                              {e.tool}
                            </span>
                            <span
                              className={`text-[10px] font-bold px-1.5 py-0.5 rounded shrink-0 ${
                                e.tier === 'L1' ? 'bg-accent-soft' : 'surface-alt border hairline'
                              }`}
                            >
                              {e.tier}
                            </span>
                            <span className="text-[10px] ink-muted shrink-0">
                              {e.agent} · {e.node}
                            </span>
                          </div>
                          <div className="text-[10px] ink-muted pl-4 mt-0.5 truncate" title={e.cmd}>
                            {e.time} · {e.cmd}
                          </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {e.output && (
                            <button
                              type="button"
                              onClick={() => setExpandedAudit(openOut ? null : e.id)}
                              className="btn-ghost px-1.5 py-0.5 text-[9px] cursor-pointer"
                            >
                              {openOut ? 'HIDE' : 'OUT'}
                            </button>
                          )}
                          <span
                            className={`text-[10px] font-extrabold ${
                              isErr ? 'accent' : ''
                            }`}
                          >
                            {e.status}
                            {e.ms ? ` · ${e.ms}ms` : ''}
                          </span>
                        </div>
                      </div>
                      {e.output && (
                        <div className="koma-collapse" data-open={openOut}>
                          <div className="koma-collapse-inner">
                            <pre
                              className="p-2.5 mt-1 rounded-lg text-[10px] leading-4 whitespace-pre-wrap break-words h-28 overflow-y-auto"
                              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                            >
                              {e.output}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
