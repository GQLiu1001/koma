import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import { nodeSignature, type AuthLogRow, type NodeItem } from '../types/koma';

export type GuardTab = 'alerts' | 'firewall' | 'auth' | 'cron' | 'backup';

interface GuardModalProps {
  open: boolean;
  initialTab: GuardTab;
  node: NodeItem | null;
  onClose: () => void;
  onImported: () => void;
  toast: (msg: string) => void;
}

const CHANNELS = [
  { id: 'bark', label: 'BARK', ph: 'https://api.day.app/YourKey' },
  { id: 'wecom', label: 'WECOM', ph: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
  { id: 'feishu', label: 'FEISHU', ph: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
  { id: 'dingtalk', label: 'DINGTALK', ph: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
];

export function GuardModal({ open, initialTab, node, onClose, onImported, toast }: GuardModalProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);

  const [tab, setTab] = useState<GuardTab>(initialTab);
  const [channel, setChannel] = useState('bark');
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [rules, setRules] = useState({ down: true, disk: true, mem: true, sshBan: false });
  const [testingPush, setTestingPush] = useState(false);

  // Live Firewall / SSH Auth / Cron / Backup state
  const [ufwRaw, setUfwRaw] = useState('');
  const [fwPort, setFwPort] = useState('');
  const [fwAction, setFwAction] = useState<'allow' | 'deny'>('allow');
  const [banIp, setBanIp] = useState('');
  const [authFilter, setAuthFilter] = useState<'all' | 'failed' | 'accepted'>('all');
  const [authLogs, setAuthLogs] = useState<AuthLogRow[]>([]);
  const [cronLines, setCronLines] = useState<string[]>([]);
  const [newCronExpr, setNewCronExpr] = useState('0 3 * * *');
  const [newCronCmd, setNewCronCmd] = useState('');
  const [remoteTarget, setRemoteTarget] = useState<'local' | 'r2' | 's3' | 'oss' | 'cos'>('local');
  const [remotePath, setRemotePath] = useState('/srv/backups');
  const [backupFiles, setBackupFiles] = useState<string[]>([]);
  const [runningBackup, setRunningBackup] = useState(false);
  const [boundSig, setBoundSig] = useState(sig);
  const [loadedTabs, setLoadedTabs] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);

  if (boundSig !== sig) {
    setBoundSig(sig);
    setUfwRaw('');
    setAuthLogs([]);
    setCronLines([]);
    setBackupFiles([]);
    setLoadedTabs({});
  }

  const activeTabKey = `${sig}:${tab}`;
  const isTabLoading = Boolean(nodeId && tab !== 'alerts' && (loading || !loadedTabs[activeTabKey]));

  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;
  const importInputRef = useRef<HTMLInputElement>(null);

  // Immediately wipe per-node cached logs/rules when switching SSH nodes so stale Node A IPs are NEVER shown on Node B!
  useEffect(() => {
    setUfwRaw('');
    setAuthLogs([]);
    setCronLines([]);
    setBackupFiles([]);
  }, [sig]);

  useEffect(() => {
    if (!open) return;
    api
      .getState<{ urls?: Record<string, string>; rules?: { down: boolean; disk: boolean; mem: boolean; sshBan: boolean } }>(
        'guard_alerts',
      )
      .then((res) => {
        if (res.exists && res.value) {
          if (res.value.urls) setUrls(res.value.urls);
          if (res.value.rules) setRules((prev) => ({ ...prev, ...res.value!.rules }));
        }
      })
      .catch(() => {});
    api
      .getState<{ target?: 'local' | 'r2' | 's3' | 'oss' | 'cos'; path?: string }>('guard_backup')
      .then((res) => {
        if (res.exists && res.value) {
          if (res.value.target) setRemoteTarget(res.value.target);
          if (res.value.path) setRemotePath(res.value.path);
        }
      })
      .catch(() => {});
  }, [open]);

  const persistAlerts = async (nextUrls = urls, nextRules = rules, showToast = false, label = '') => {
    try {
      await api.setState('guard_alerts', { urls: nextUrls, rules: nextRules });
      if (showToast) toast(`SAVED // ${label}`);
    } catch {
      toast('ERR // FAILED TO SAVE ALERT SETTINGS');
    }
  };

  const persistBackup = async (target = remoteTarget, path = remotePath) => {
    try {
      await api.setState('guard_backup', { target, path });
      toast(`SAVED // ${target.toUpperCase()}`);
    } catch {
      toast('ERR // FAILED TO SAVE BACKUP SETTINGS');
    }
  };

  const loadTabData = async (target: GuardTab) => {
    if (!node) return;
    const reqSig = sig;
    const reqNodeId = node.id;
    const tKey = `${reqSig}:${target}`;
    setLoading(true);
    try {
      if (target === 'firewall') {
        const res = await api.exec(reqNodeId, 'ufw status numbered 2>&1 || iptables -S INPUT | head -n 30');
        if (activeSigRef.current === reqSig) {
          setUfwRaw((res.stdout || res.stderr || '').trim());
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      } else if (target === 'auth') {
        const rows = await api.authLogs(reqNodeId);
        if (activeSigRef.current === reqSig) {
          setAuthLogs(rows);
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      } else if (target === 'cron') {
        const res = await api.exec(reqNodeId, 'crontab -l 2>/dev/null || true');
        if (activeSigRef.current === reqSig) {
          setCronLines(
            res.stdout
              .split('\n')
              .map((l) => l.trim())
              .filter((l) => l && !l.startsWith('#')),
          );
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      } else if (target === 'backup') {
        const res = await api.exec(reqNodeId, 'ls -lh /srv/backups 2>/dev/null | tail -n +2 || true');
        if (activeSigRef.current === reqSig) {
          setBackupFiles(res.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      }
    } catch {
      if (activeSigRef.current === reqSig) {
        setLoadedTabs((m) => ({ ...m, [tKey]: true }));
      }
    } finally {
      if (activeSigRef.current === reqSig) setLoading(false);
    }
  };

  const switchTab = (next: GuardTab) => {
    if (next === tab) {
      if (nodeId && next !== 'alerts') loadTabData(next);
      return;
    }
    setTab(next);
    if (nodeId && next !== 'alerts') setLoading(true);
  };

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      if (nodeId && initialTab !== 'alerts') setLoading(true);
    }
  }, [open, initialTab, sig]);

  useEffect(() => {
    if (open && nodeId && tab !== 'alerts') loadTabData(tab);
  }, [open, tab, sig]);

  const handleTestPush = async () => {
    const url = (urls[channel] || '').trim();
    if (!url) {
      toast('ERR // ENTER WEBHOOK URL FIRST');
      return;
    }
    setTestingPush(true);
    try {
      await persistAlerts(urls, rules, false);
      await api.testAlert(channel, url);
      toast(`PUSH SENT // ${channel.toUpperCase()}`);
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    } finally {
      setTestingPush(false);
    }
  };

  const applyUfwRule = async () => {
    if (!nodeId || !fwPort.trim()) return;
    const clean = fwPort.trim().replace(/[^0-9a-zA-Z/]/g, '');
    const res = await api.exec(nodeId, `ufw ${fwAction} ${clean}`);
    toast(res.exit_code === 0 ? `UFW ${fwAction.toUpperCase()} // ${clean}` : `ERR // ${res.stderr.trim() || 'UFW FAILED'}`);
    setFwPort('');
    loadTabData('firewall');
  };

  const banAddress = async (ip: string) => {
    if (!nodeId || !ip.trim()) return;
    const clean = ip.trim().replace(/[^0-9a-fA-F:.]/g, '');
    const res = await api.exec(nodeId, `ufw insert 1 deny from ${clean}`);
    toast(res.exit_code === 0 ? `BANNED ON ${nodeId.toUpperCase()} // ${clean}` : `ERR // ${res.stderr.trim() || 'BAN FAILED'}`);
    setBanIp('');
    if (tab === 'firewall') loadTabData('firewall');
  };

  const addCron = async () => {
    if (!nodeId || !newCronCmd.trim()) return;
    const line = `${newCronExpr.trim()} ${newCronCmd.trim()}`;
    const escaped = line.replace(/'/g, `'\\''`);
    const res = await api.exec(nodeId, `(crontab -l 2>/dev/null; echo '${escaped}') | crontab -`);
    toast(res.exit_code === 0 ? 'CRON REGISTERED' : 'ERR // CRON FAILED');
    setNewCronCmd('');
    loadTabData('cron');
  };

  const runPrune = async (cmd: string, label: string) => {
    if (!nodeId) {
      toast('ERR // SELECT AN SSH NODE FIRST');
      return;
    }
    const res = await api.exec(nodeId, cmd);
    toast(res.exit_code === 0 ? `PRUNED // ${label}` : `ERR // ${(res.stderr || label).trim().slice(0, 60)}`);
  };

  const runBackupNow = async () => {
    if (!node || runningBackup) {
      if (!node) toast('ERR // SELECT AN SSH NODE FIRST');
      return;
    }
    setRunningBackup(true);
    try {
      const remoteSync =
        remoteTarget !== 'local' && remotePath.trim() && !remotePath.trim().startsWith('/')
          ? ` && if command -v rclone >/dev/null 2>&1; then rclone copy "$OUT" '${remotePath.trim().replace(/'/g, '')}'; else echo "ERR_NO_RCLONE" >&2; exit 8; fi`
          : '';
      const script = `mkdir -p /srv/backups && OUT="/srv/backups/koma-${node.id}-$(date +%Y%m%d-%H%M%S).tar.gz" && tar -czf "$OUT" --ignore-failed-read /etc/caddy /etc/nginx /srv/compose 2>/dev/null || tar -czf "$OUT" -T /dev/null${remoteSync} && echo "CREATED:$OUT"`;
      const res = await api.exec(node.id, script);
      if (res.exit_code === 0) {
        toast(remoteSync ? `SNAPSHOT + RCLONE SYNC OK` : `SNAPSHOT CREATED IN /srv/backups`);
        loadTabData('backup');
      } else if (res.stderr.includes('ERR_NO_RCLONE')) {
        toast('ERR // INSTALL RCLONE ON NODE FOR REMOTE OFFSITE SYNC');
        loadTabData('backup');
      } else {
        toast(`ERR // ${(res.stderr || 'BACKUP FAILED').trim().slice(0, 70)}`);
      }
    } finally {
      setRunningBackup(false);
    }
  };

  const handleImportFile = async (file: File) => {
    try {
      const txt = await file.text();
      const parsed = JSON.parse(txt);
      const res = await api.importBundle(parsed);
      toast(`IMPORTED .KOMA // ${res.imported_nodes} NODE(S)`);
      onImported();
    } catch (e) {
      toast(`ERR // INVALID .KOMA BUNDLE: ${String(e)}`);
    }
  };

  const filteredAuth = authLogs.filter((a) =>
    authFilter === 'all' ? true : authFilter === 'failed' ? a.status === 'FAILED' : a.status === 'ACCEPTED',
  );

  const flexTabs = tab === 'firewall' || tab === 'auth' || tab === 'cron';
  const curChan = CHANNELS.find((c) => c.id === channel) || CHANNELS[0];

  return (
    <Modal open={open} title={nodeId ? `GUARD // ${nodeId.toUpperCase()}` : 'GUARD'} onClose={onClose}>
      <div className="flex flex-col flex-1 min-h-0 gap-3.5 mono text-xs">
        <div className="shrink-0 grid grid-cols-5 gap-1 p-1 rounded-lg border hairline surface-alt w-full">
          {(
            [
              ['alerts', 'ALERTS'],
              ['firewall', 'FIREWALL'],
              ['auth', 'SSH AUTH'],
              ['cron', 'CRON'],
              ['backup', 'BACKUP'],
            ] as [GuardTab, string][]
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => switchTab(k)}
              className={`${tab === k ? 'btn-primary' : 'seg-off'} w-full py-1.5 text-center text-[11px] cursor-pointer`}
            >
              {lbl}
            </button>
          ))}
        </div>

        <div
          className={
            flexTabs
              ? 'sub-anim flex flex-col flex-1 min-h-0 gap-3'
              : 'sub-anim flex-1 overflow-y-auto space-y-3 min-h-0 pr-1'
          }
        >
          {tab === 'alerts' && (
            <>
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-1.5">
                  <div className="flex flex-wrap gap-1.5">
                    {CHANNELS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setChannel(c.id)}
                        className={`${channel === c.id ? 'btn-primary' : 'btn-ghost'} w-20 py-1.5 text-center text-[10px] cursor-pointer`}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                  <span className="text-[10px] ink-muted font-bold">DAEMON LOOP: 60S</span>
                </div>
                <div className="flex gap-2">
                  <input
                    value={urls[channel] || ''}
                    onChange={(e) => setUrls({ ...urls, [channel]: e.target.value })}
                    placeholder={curChan.ph}
                    className="flex-1 px-3 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={testingPush}
                    onClick={handleTestPush}
                    className="btn-ghost px-2.5 py-1.5 text-center text-[10px] shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {testingPush ? '...' : 'TEST'}
                  </button>
                  <button
                    type="button"
                    onClick={() => persistAlerts(urls, rules, true, curChan.label)}
                    className="btn-accent w-20 py-1.5 text-center text-[11px] shrink-0 cursor-pointer"
                  >
                    SAVE
                  </button>
                </div>
              </div>
              <div className="border hairline rounded-xl px-3.5 divide-y divide-[var(--line)]">
                {(
                  [
                    ['down', 'SSH HEALTHCHECK FAIL (3x)', '60S'],
                    ['disk', 'DISK USAGE > 85%', '60S'],
                    ['mem', 'MEM USAGE > 90% (3x)', '60S'],
                    ['sshBan', 'SSH FAILED LOGINS >= 5', '60S'],
                  ] as const
                ).map(([k, desc, freq]) => (
                  <div key={k} className="py-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-bold">{desc}</span>
                      <span className="text-[10px] ink-muted">{freq}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...rules, [k]: !rules[k] };
                        setRules(next);
                        persistAlerts(urls, next, false);
                      }}
                      className={`${rules[k] ? 'btn-accent' : 'btn-ghost'} w-14 py-1 text-center text-[10px] cursor-pointer`}
                    >
                      {rules[k] ? 'ON' : 'OFF'}
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === 'firewall' && (
            <>
              <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <input
                    value={fwPort}
                    onChange={(e) => setFwPort(e.target.value)}
                    placeholder="8080/tcp"
                    className="w-28 px-2.5 py-1 text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => setFwAction((a) => (a === 'allow' ? 'deny' : 'allow'))}
                    className={`${fwAction === 'allow' ? 'btn-primary' : 'btn-accent'} w-16 py-1 text-center text-[10px] uppercase cursor-pointer`}
                  >
                    {fwAction}
                  </button>
                  <button
                    type="button"
                    onClick={applyUfwRule}
                    className="btn-ghost w-14 py-1 text-center text-[10px] cursor-pointer"
                  >
                    + RULE
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    value={banIp}
                    onChange={(e) => setBanIp(e.target.value)}
                    placeholder="IP to ban"
                    className="w-28 px-2.5 py-1 text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => banAddress(banIp)}
                    className="btn-accent w-14 py-1 text-center text-[10px] cursor-pointer"
                  >
                    BAN
                  </button>
                </div>
              </div>
              {!nodeId ? (
                <pre
                  className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto text-[11px] leading-5 whitespace-pre-wrap"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  SELECT OR ADD AN SSH NODE TO INSPECT LIVE UFW / IPTABLES RULES
                </pre>
              ) : isTabLoading && !ufwRaw ? (
                <TermSkeleton lines={7} className="flex-1 min-h-0 p-4 rounded-xl border hairline" />
              ) : (
                <pre
                  className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto text-[11px] leading-5 whitespace-pre-wrap"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  {ufwRaw || 'UFW inactive or no rules'}
                </pre>
              )}
            </>
          )}

          {tab === 'auth' && (
            <>
              <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
                  {(
                    [
                      ['all', 'ALL'],
                      ['failed', 'FAILED'],
                      ['accepted', 'ACCEPTED'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setAuthFilter(k)}
                      className={`${authFilter === k ? 'btn-primary' : 'seg-off'} w-20 py-1 text-center text-[10px] cursor-pointer`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => loadTabData('auth')}
                  className="btn-ghost px-2.5 py-1 text-[10px] cursor-pointer"
                >
                  REFRESH
                </button>
              </div>
              <div className="flex-1 min-h-0 border hairline rounded-xl divide-y divide-[var(--line)] overflow-y-auto">
                {isTabLoading && authLogs.length === 0 ? (
                  [0, 1, 2, 3, 4].map((i) => (
                    <div key={i} className="px-3.5 py-3 flex items-center justify-between gap-3">
                      <div className="space-y-1.5 flex-1">
                        <span className="skel block h-3.5 w-44" />
                        <span className="skel block h-3 w-64" />
                      </div>
                      <span className="skel h-6 w-16 shrink-0" />
                    </div>
                  ))
                ) : filteredAuth.length === 0 ? (
                  <div className="py-10 text-center ink-muted text-[11px]">
                    {!nodeId ? 'ADD AN SSH NODE TO INSPECT AUTH LOGS' : 'NO AUTH RECORDS'}
                  </div>
                ) : (
                  filteredAuth.map((a, idx) => (
                    <div key={`${a.ip}-${idx}`} className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className={a.status === 'FAILED' ? 'dot-live' : 'dot-ok'} />
                          <span className="font-extrabold">{a.ip}</span>
                          <span
                            className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                              a.status === 'FAILED' ? 'bg-accent-soft' : 'surface-alt ink-soft'
                            }`}
                          >
                            {a.status}
                          </span>
                          <span className="text-[10px] ink-muted">{a.user}</span>
                        </div>
                        <div className="text-[10px] ink-muted pl-4 mt-0.5 truncate" title={a.raw}>
                          {a.raw}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => banAddress(a.ip)}
                        className={`${a.status === 'FAILED' ? 'btn-accent' : 'btn-ghost'} w-16 py-1 text-center text-[10px] shrink-0 cursor-pointer`}
                      >
                        BAN
                      </button>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {tab === 'cron' && (
            <>
              <div className="flex-1 min-h-0 border hairline rounded-xl divide-y divide-[var(--line)] overflow-y-auto">
                {isTabLoading && cronLines.length === 0 ? (
                  [0, 1, 2, 3].map((i) => (
                    <div key={i} className="px-3.5 py-3">
                      <span className="skel block h-3.5" style={{ width: `${45 + ((i * 17) % 40)}%` }} />
                    </div>
                  ))
                ) : cronLines.length === 0 ? (
                  <div className="py-10 text-center ink-muted text-[11px]">
                    {!nodeId ? 'SELECT AN SSH NODE FIRST' : 'NO CRONTAB ENTRIES ON NODE'}
                  </div>
                ) : (
                  cronLines.map((line, i) => (
                    <div key={i} className="px-3.5 py-2.5 flex items-center justify-between gap-2 text-[11px]">
                      <span className="font-bold truncate" title={line}>
                        {line}
                      </span>
                    </div>
                  ))
                )}
              </div>
              <div className="shrink-0 p-3 rounded-xl surface-alt border hairline grid grid-cols-12 gap-2">
                <input
                  value={newCronExpr}
                  onChange={(e) => setNewCronExpr(e.target.value)}
                  placeholder="0 3 * * *"
                  className="col-span-3 px-2.5 py-1.5 text-[11px] font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <input
                  value={newCronCmd}
                  onChange={(e) => setNewCronCmd(e.target.value)}
                  placeholder="/usr/bin/command"
                  className="col-span-7 px-2.5 py-1.5 text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={addCron}
                  className="col-span-2 btn-accent py-1.5 text-center text-[10px] cursor-pointer"
                >
                  + ADD
                </button>
              </div>
            </>
          )}

          {tab === 'backup' && (
            <>
              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-extrabold">SERVER SNAPSHOT &amp; RCLONE TARGET</span>
                  <div className="inline-flex gap-1">
                    {(['local', 'r2', 's3', 'oss', 'cos'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setRemoteTarget(k)}
                        className={`${remoteTarget === k ? 'btn-primary' : 'btn-ghost'} w-14 py-0.5 text-center text-[10px] uppercase cursor-pointer`}
                      >
                        {k}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <input
                    value={remotePath}
                    onChange={(e) => setRemotePath(e.target.value)}
                    placeholder={remoteTarget === 'local' ? '/srv/backups' : 'rclone-remote:bucket/koma'}
                    className="flex-1 px-2.5 py-1.5 text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => persistBackup(remoteTarget, remotePath)}
                    className="btn-ghost w-16 py-1.5 text-center text-[10px] cursor-pointer"
                  >
                    SAVE
                  </button>
                  <button
                    type="button"
                    disabled={runningBackup || !nodeId}
                    onClick={runBackupNow}
                    className="btn-accent px-3 py-1.5 text-center text-[10px] cursor-pointer disabled:opacity-45"
                  >
                    {runningBackup ? 'RUNNING...' : 'RUN SNAPSHOT'}
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline flex items-center justify-between gap-2">
                <div>
                  <span className="font-extrabold block">.KOMA MIGRATION BUNDLE</span>
                  <span className="text-[10px] ink-muted">EXPORT / IMPORT NODES, PROJECTS &amp; ROUTES</span>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    ref={importInputRef}
                    type="file"
                    accept=".json,.koma"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) handleImportFile(f);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => importInputRef.current?.click()}
                    className="btn-ghost px-2.5 py-1 text-[10px] cursor-pointer"
                  >
                    IMPORT
                  </button>
                  <a
                    href={api.exportBundleUrl()}
                    download="koma-migration.koma.json"
                    className="btn-primary px-2.5 py-1 text-[10px] cursor-pointer"
                  >
                    EXPORT
                  </a>
                </div>
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <span className="font-extrabold block">PRUNE TARGETS</span>
                <div className="divide-y divide-[var(--line)] border-t hairline">
                  {[
                    ['JOURNALD LOGS', 'journalctl --vacuum-size=100M'],
                    ['PODMAN IMAGES', 'podman image prune -f'],
                    ['DOCKER IMAGES', 'docker image prune -f'],
                    ['APT CACHE', 'apt-get clean'],
                  ].map(([lbl, cmd]) => (
                    <div key={lbl} className="py-1.5 flex items-center justify-between gap-2 text-[11px]">
                      <div className="min-w-0">
                        <span className="font-bold">{lbl}</span>
                        <span className="text-[10px] ink-muted ml-2">{cmd}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => runPrune(cmd, lbl)}
                        className="btn-ghost w-16 py-0.5 text-center text-[10px] cursor-pointer shrink-0"
                      >
                        PRUNE
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-extrabold">/srv/backups ({backupFiles.length})</span>
                  <button
                    type="button"
                    onClick={() => loadTabData('backup')}
                    className="btn-ghost px-2.5 py-0.5 text-[10px] cursor-pointer"
                  >
                    REFRESH
                  </button>
                </div>
                <div className="divide-y divide-[var(--line)] border-t hairline">
                  {isTabLoading && backupFiles.length === 0 ? (
                    [0, 1].map((i) => (
                      <div key={i} className="py-2">
                        <span className="skel block h-3 w-52" />
                      </div>
                    ))
                  ) : backupFiles.length === 0 ? (
                    <div className="py-4 text-center ink-muted text-[10px]">NO SNAPSHOTS IN /srv/backups</div>
                  ) : (
                    backupFiles.map((f, i) => (
                      <div key={i} className="py-1.5 text-[11px] truncate" title={f}>
                        {f}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
