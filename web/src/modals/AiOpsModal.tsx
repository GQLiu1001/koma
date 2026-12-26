import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import type { AiApproval, AiAuditEntry, AiConfig } from '../types/koma';

interface AiOpsModalProps {
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  toast: (msg: string) => void;
}

export function AiOpsModal({ open, onClose, onChanged, toast }: AiOpsModalProps) {
  const [tab, setTab] = useState<'mcp' | 'approvals' | 'audit'>('mcp');
  const [cfg, setCfg] = useState<AiConfig>({ policy: 'approve_writes', token: '' });
  const [approvals, setApprovals] = useState<AiApproval[]>([]);
  const [audit, setAudit] = useState<AiAuditEntry[]>([]);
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
    if (open) load();
  }, [open]);

  const copy = (txt: string, label: string) => {
    navigator.clipboard?.writeText(txt).catch(() => {});
    toast('COPIED // ' + label);
  };

  const snippet = (() => {
    if (client === 'claude') {
      return JSON.stringify(
        {
          mcpServers: {
            koma: { type: 'http', url: endpoint, headers: { Authorization: `Bearer ${cfg.token}` } },
          },
        },
        null,
        2,
      );
    }
    if (client === 'cursor') {
      return JSON.stringify(
        { mcpServers: { koma: { command: 'koma', args: ['mcp'], env: { KOMA_TOKEN: cfg.token } } } },
        null,
        2,
      );
    }
    return JSON.stringify(
      { mcpServers: { koma: { serverUrl: endpoint, headers: { Authorization: `Bearer ${cfg.token}` } } } },
      null,
      2,
    );
  })();

  const handlePolicy = async (policy: string) => {
    const next = await api.setAiPolicy(policy);
    setCfg(next);
    onChanged();
    toast('AI POLICY // ' + next.policy.toUpperCase());
  };

  const handleRotate = async () => {
    const next = await api.rotateAiToken();
    setCfg(next);
    toast('MCP TOKEN ROTATED');
  };

  const handleResolve = async (id: string, approve: boolean) => {
    await api.resolveApproval(id, approve);
    await load();
    onChanged();
    toast(approve ? 'APPROVED & EXECUTED' : 'REJECTED');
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
                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-accent-soft">RUST LIVE</span>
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
                      onClick={() => copy(endpoint, 'MCP URL')}
                      className="accent font-bold text-[10px] shrink-0 cursor-pointer"
                    >
                      COPY
                    </button>
                  </div>
                  <div className="px-2.5 py-1.5 rounded-lg surface border hairline flex items-center justify-between gap-2 min-w-0">
                    <span className="truncate" title="koma mcp">
                      <b>STDIO</b> koma mcp
                    </span>
                    <button
                      type="button"
                      onClick={() => copy('koma mcp', 'STDIO CMD')}
                      className="accent font-bold text-[10px] shrink-0 cursor-pointer"
                    >
                      COPY
                    </button>
                  </div>
                </div>

                <div className="flex items-center gap-1.5">
                  <input
                    readOnly
                    type={showToken ? 'text' : 'password'}
                    value={cfg.token}
                    className="flex-1 px-2.5 py-1.5 text-[11px] surface border hairline"
                  />
                  <button
                    type="button"
                    onClick={() => setShowToken((v) => !v)}
                    className="btn-ghost w-14 py-1.5 text-center text-[10px] cursor-pointer"
                  >
                    {showToken ? 'HIDE' : 'SHOW'}
                  </button>
                  <button
                    type="button"
                    onClick={() => copy(cfg.token, 'MCP TOKEN')}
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
                    onClick={() => copy(snippet, 'MCP CONFIG JSON')}
                    className="btn-accent w-24 py-1 text-center text-[10px] cursor-pointer"
                  >
                    COPY JSON
                  </button>
                </div>
                <pre
                  className="p-2.5 rounded-lg text-[10px] leading-4 overflow-x-auto"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  {snippet}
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
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-accent shrink-0">
                          {a.tier}
                        </span>
                        <span className="font-extrabold truncate" title={a.tool}>
                          {a.tool}
                        </span>
                        <span className="text-[10px] px-1.5 py-0.5 rounded surface-alt border hairline shrink-0">
                          {a.agent}
                        </span>
                        <span className="text-[10px] font-bold accent shrink-0">{a.node}</span>
                      </div>
                      <span className="text-[10px] ink-muted shrink-0">{a.time}</span>
                    </div>
                    <div
                      className="px-2.5 py-1.5 rounded-lg text-[11px] break-all"
                      style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                    >
                      $ {a.cmd}
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] ink-muted truncate" title={a.reason}>
                        SNAP {a.snap} · {a.reason}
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
                audit.map((e) => (
                  <div key={e.id} className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`${
                            e.status === 'REJECTED' ? 'dot-off' : e.tier === 'L1' ? 'dot-live' : 'dot-ok'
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
                    <span
                      className={`text-[10px] font-extrabold shrink-0 ${
                        e.status === 'REJECTED' ? 'ink-muted' : e.tier === 'L1' ? 'accent' : ''
                      }`}
                    >
                      {e.status}
                      {e.ms ? ` · ${e.ms}ms` : ''}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </Modal>
  );
}
