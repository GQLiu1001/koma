import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import type { AuthLogRow } from '../types/koma';

export type GuardTab = 'alerts' | 'firewall' | 'auth' | 'cron' | 'backup';

interface GuardModalProps {
  open: boolean;
  initialTab: GuardTab;
  nodeId: string;
  onClose: () => void;
  toast: (msg: string) => void;
}

const CHANNELS = [
  { id: 'bark', label: 'BARK', ph: 'https://api.day.app/YourKey/' },
  { id: 'wecom', label: 'WECOM', ph: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=...' },
  { id: 'feishu', label: 'FEISHU', ph: 'https://open.feishu.cn/open-apis/bot/v2/hook/...' },
  { id: 'dingtalk', label: 'DINGTALK', ph: 'https://oapi.dingtalk.com/robot/send?access_token=...' },
  { id: 'smtp', label: 'SMTP', ph: 'ops@example.com' },
];

export function GuardModal({ open, initialTab, nodeId, onClose, toast }: GuardModalProps) {
  const [tab, setTab] = useState<GuardTab>(initialTab);
  const [channel, setChannel] = useState('bark');
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [rules, setRules] = useState({ down: true, disk: true, mem: true, sshBan: false });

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
  const [loading, setLoading] = useState(false);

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

  const persistAlerts = (nextUrls = urls, nextRules = rules) => {
    api.setState('guard_alerts', { urls: nextUrls, rules: nextRules }).catch(() => {});
  };

  const persistBackup = (target = remoteTarget, path = remotePath) => {
    api.setState('guard_backup', { target, path }).catch(() => {});
  };

  const switchTab = (next: GuardTab) => {
    setTab(next);
    if (nodeId && next !== 'alerts') setLoading(true);
  };

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      if (nodeId && initialTab !== 'alerts') setLoading(true);
    }
  }, [open, initialTab, nodeId]);

  const loadTabData = async (target: GuardTab) => {
    if (!nodeId) return;
    setLoading(true);
    try {
      if (target === 'firewall') {
        const res = await api.exec(nodeId, 'ufw status numbered 2>&1 || iptables -S INPUT | head -n 30');
        setUfwRaw((res.stdout || res.stderr || '').trim());
      } else if (target === 'auth') {
        setAuthLogs(await api.authLogs(nodeId));
      } else if (target === 'cron') {
        const res = await api.exec(nodeId, 'crontab -l 2>/dev/null || true');
        setCronLines(
          res.stdout
            .split('\n')
            .map((l) => l.trim())
            .filter((l) => l && !l.startsWith('#')),
        );
      } else if (target === 'backup') {
        const res = await api.exec(nodeId, 'ls -lh /srv/backups 2>/dev/null | tail -n +2 || true');
        setBackupFiles(res.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
      }
    } catch {
      // keep clean empty state
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && nodeId && tab !== 'alerts') loadTabData(tab);
  }, [open, tab, nodeId]);

  const applyUfwRule = async () => {
    if (!nodeId || !fwPort.trim()) return;
    const clean = fwPort.trim().replace(/[^0-9a-zA-Z/]/g, '');
    const res = await api.exec(nodeId, `ufw ${fwAction} ${clean}`);
    toast(res.exit_code === 0 ? `UFW ${fwAction.toUpperCase()} // ${clean}` : 'ERR // UFW FAILED');
    setFwPort('');
    loadTabData('firewall');
  };

  const banAddress = async (ip: string) => {
    if (!nodeId || !ip.trim()) return;
    const clean = ip.trim().replace(/[^0-9a-fA-F:.]/g, '');
    const res = await api.exec(nodeId, `ufw insert 1 deny from ${clean}`);
    toast(res.exit_code === 0 ? `BANNED // ${clean}` : 'ERR // BAN FAILED');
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
    toast(res.exit_code === 0 ? `PRUNED // ${label}` : `ERR // ${label}`);
  };

  const filteredAuth = authLogs.filter((a) =>
    authFilter === 'all' ? true : authFilter === 'failed' ? a.status === 'FAILED' : a.status === 'ACCEPTED',
  );

  const flexTabs = tab === 'firewall' || tab === 'auth' || tab === 'cron';
  const curChan = CHANNELS.find((c) => c.id === channel) || CHANNELS[0];

  return (
    <Modal open={open} title="GUARD" onClose={onClose}>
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
                <div className="flex gap-2">
                  <input
                    value={urls[channel] || ''}
                    onChange={(e) => setUrls({ ...urls, [channel]: e.target.value })}
                    placeholder={curChan.ph}
                    className="flex-1 px-3 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      persistAlerts(urls, rules);
                      toast(urls[channel] ? `SAVED // ${curChan.label}` : 'SAVED // CLEARED');
                    }}
                    className="btn-accent w-24 py-1.5 text-center text-[11px] shrink-0 cursor-pointer"
                  >
                    SAVE
                  </button>
                </div>
              </div>
              <div className="border hairline rounded-xl px-3.5 divide-y divide-[var(--line)]">
                {(
                  [
                    ['down', 'HEALTHCHECK FAIL (3x)', '60S'],
                    ['disk', 'DISK USAGE > 85%', '5M'],
                    ['mem', 'MEM USAGE > 90% (3M)', '60S'],
                    ['sshBan', 'FAIL2BAN SSH BAN', 'LIVE'],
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
                        persistAlerts(urls, next);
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
              <pre
                className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto text-[11px] leading-5 whitespace-pre-wrap"
                style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
              >
                {!nodeId
                  ? 'SELECT OR ADD AN SSH NODE TO INSPECT LIVE UFW / IPTABLES RULES'
                  : loading
                    ? 'Querying UFW status over SSH...'
                    : ufwRaw || 'UFW inactive or no rules'}
              </pre>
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
                {loading && filteredAuth.length === 0 ? (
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
                {loading && cronLines.length === 0 ? (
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
                  <span className="font-extrabold">REMOTE OFFSITE</span>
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
                    placeholder="r2://bucket/node or /srv/backups"
                    className="flex-1 px-2.5 py-1.5 text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      persistBackup(remoteTarget, remotePath);
                      toast(`SAVED // ${remoteTarget.toUpperCase()}`);
                    }}
                    className="btn-accent w-20 py-1.5 text-center text-[10px] cursor-pointer"
                  >
                    SAVE
                  </button>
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
                  {backupFiles.length === 0 ? (
                    <div className="py-4 text-center ink-muted text-[10px]">NO BACKUP FILES IN /srv/backups</div>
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
