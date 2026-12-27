import { useEffect, useRef, useState } from 'react';
import { RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import { nodeSignature, nodeTargetFingerprint, type AuthLogRow, type NodeItem } from '../types/koma';

export type GuardTab = 'fail2ban' | 'auth' | 'firewall' | 'alerts' | 'cron' | 'backup';

interface GuardModalProps {
  open: boolean;
  initialTab: GuardTab;
  node: NodeItem | null;
  onClose: () => void;
  onImported: () => void;
  toast: (msg: string) => void;
}

interface F2bLogEvent {
  time: string;
  kind: 'BAN' | 'UNBAN' | 'FOUND' | 'INFO';
  ip: string;
  raw: string;
}

interface Fail2BanSnapshot {
  state: 'active' | 'no_jail' | 'inactive' | 'missing' | 'error';
  errorMsg?: string;
  maxRetry: number;
  findTimeSec: number;
  curFailed: number;
  totalFailed: number;
  curBanned: number;
  totalBanned: number;
  bannedIps: string[];
  events: F2bLogEvent[];
}

function formatWindowDuration(sec: number): string {
  if (!sec || sec <= 0) return '10 min';
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60} min`;
  return `${sec}s`;
}

function resolveLocalBackupDir(target: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  if (target === 'local' && trimmed.startsWith('/') && !/['"\0\n\r;&|$`]/.test(trimmed)) {
    const clean = trimmed.replace(/\/+$/, '');
    if (clean && clean !== '/') return clean;
  }
  return '/srv/backups';
}

function parseFail2BanOutput(stdout: string, exitCode = 0, stderr = ''): Fail2BanSnapshot {
  if (exitCode !== 0) {
    return {
      state: 'error',
      errorMsg: (stderr || stdout || `Probe exited with code ${exitCode}`).trim(),
      maxRetry: 5,
      findTimeSec: 600,
      curFailed: 0,
      totalFailed: 0,
      curBanned: 0,
      totalBanned: 0,
      bannedIps: [],
      events: [],
    };
  }
  const lines = stdout.split('\n');
  const first = (lines[0] || '').trim();
  if (first === 'STATE:MISSING') {
    return {
      state: 'missing',
      maxRetry: 5,
      findTimeSec: 600,
      curFailed: 0,
      totalFailed: 0,
      curBanned: 0,
      totalBanned: 0,
      bannedIps: [],
      events: [],
    };
  }
  if (first === 'STATE:INACTIVE') {
    return {
      state: 'inactive',
      maxRetry: 5,
      findTimeSec: 600,
      curFailed: 0,
      totalFailed: 0,
      curBanned: 0,
      totalBanned: 0,
      bannedIps: [],
      events: [],
    };
  }
  if (first === 'STATE:NO_JAIL') {
    return {
      state: 'no_jail',
      maxRetry: 5,
      findTimeSec: 600,
      curFailed: 0,
      totalFailed: 0,
      curBanned: 0,
      totalBanned: 0,
      bannedIps: [],
      events: [],
    };
  }
  if (first !== 'STATE:ACTIVE') {
    return {
      state: 'error',
      errorMsg: (stderr || stdout || 'Unable to verify Fail2Ban status').trim(),
      maxRetry: 5,
      findTimeSec: 600,
      curFailed: 0,
      totalFailed: 0,
      curBanned: 0,
      totalBanned: 0,
      bannedIps: [],
      events: [],
    };
  }

  const sepIdx = lines.findIndex((l) => l.trim() === '===F2B_LOG===');
  const statusLines = sepIdx >= 0 ? lines.slice(1, sepIdx) : lines.slice(1);
  const logLines = sepIdx >= 0 ? lines.slice(sepIdx + 1) : [];

  let maxRetry = 5;
  let findTimeSec = 600;
  let curFailed = 0;
  let totalFailed = 0;
  let curBanned = 0;
  let totalBanned = 0;
  let bannedIps: string[] = [];

  for (const l of statusLines) {
    if (l.startsWith('MAXRETRY:')) {
      const n = parseInt(l.slice('MAXRETRY:'.length).trim(), 10);
      if (n > 0) maxRetry = n;
    }
    if (l.startsWith('FINDTIME:')) {
      const n = parseInt(l.slice('FINDTIME:'.length).trim(), 10);
      if (n > 0) findTimeSec = n;
    }
    const cf = l.match(/Currently failed:\s*(\d+)/i);
    if (cf) curFailed = parseInt(cf[1], 10);
    const tf = l.match(/Total failed:\s*(\d+)/i);
    if (tf) totalFailed = parseInt(tf[1], 10);
    const cb = l.match(/Currently banned:\s*(\d+)/i);
    if (cb) curBanned = parseInt(cb[1], 10);
    const tb = l.match(/Total banned:\s*(\d+)/i);
    if (tb) totalBanned = parseInt(tb[1], 10);
    const bl = l.match(/Banned IP list:\s*(.*)$/i);
    if (bl) {
      bannedIps = bl[1]
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    }
  }

  const events: F2bLogEvent[] = [];
  for (const rawLine of logLines) {
    const line = rawLine.trim();
    if (!line) continue;
    const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2})/);
    const time = tsMatch ? tsMatch[1].slice(5) : '';
    const banM = line.match(/\b(?:Restore\s+)?Ban\s+([0-9a-fA-F:.]{3,45})/);
    const unbanM = line.match(/\bUnban\s+([0-9a-fA-F:.]{3,45})/);
    const foundM = line.match(/\bFound\s+([0-9a-fA-F:.]{3,45})/);

    if (unbanM) {
      events.push({ time, kind: 'UNBAN', ip: unbanM[1], raw: line });
    } else if (banM) {
      events.push({ time, kind: 'BAN', ip: banM[1], raw: line });
    } else if (foundM) {
      events.push({ time, kind: 'FOUND', ip: foundM[1], raw: line });
    } else {
      events.push({ time, kind: 'INFO', ip: '', raw: line });
    }
  }
  events.reverse();

  return {
    state: 'active',
    maxRetry,
    findTimeSec,
    curFailed,
    totalFailed,
    curBanned: Math.max(curBanned, bannedIps.length),
    totalBanned,
    bannedIps,
    events,
  };
}

const CHANNELS = [
  { id: 'bark', label: 'Bark', ph: 'https://api.day.app/YourKey' },
  { id: 'wecom', label: 'WeCom', ph: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…' },
  { id: 'feishu', label: 'Feishu', ph: 'https://open.feishu.cn/open-apis/bot/v2/hook/…' },
  { id: 'dingtalk', label: 'DingTalk', ph: 'https://oapi.dingtalk.com/robot/send?access_token=…' },
];

export function GuardModal({ open, initialTab, node, onClose, onImported, toast }: GuardModalProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);

  const [tab, setTab] = useState<GuardTab>(initialTab);
  const [channel, setChannel] = useState('bark');
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [savedUrls, setSavedUrls] = useState<Record<string, string>>({});
  const [rules, setRules] = useState({ down: true, disk: true, mem: true, sshBan: false });
  const [testingPush, setTestingPush] = useState(false);

  // Live Fail2Ban / Firewall / SSH Auth / Cron / Backup state
  const [f2b, setF2b] = useState<Fail2BanSnapshot | null>(null);
  const [f2bFilter, setF2bFilter] = useState<'all' | 'actions' | 'probes'>('all');
  const [busyIp, setBusyIp] = useState<string | null>(null);
  const [enablingF2b, setEnablingF2b] = useState(false);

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
  const [backupStateStore, setBackupStateStore] = useState<{
    target?: 'local' | 'r2' | 's3' | 'oss' | 'cos';
    path?: string;
    byNode?: Record<string, { target: 'local' | 'r2' | 's3' | 'oss' | 'cos'; path: string }>;
  }>({});
  const [backupFiles, setBackupFiles] = useState<string[]>([]);
  const [runningBackup, setRunningBackup] = useState(false);
  const [includeExportSecrets, setIncludeExportSecrets] = useState(false);
  const [pendingImport, setPendingImport] = useState<{
    fileName: string;
    bundle: Record<string, unknown>;
    nodesCount: number;
    projectsCount: number;
    secretsRedacted: boolean;
  } | null>(null);
  const [importingBundle, setImportingBundle] = useState(false);
  const [boundSig, setBoundSig] = useState(sig);
  const [loadedTabs, setLoadedTabs] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);

  if (boundSig !== sig) {
    setBoundSig(sig);
    setF2b(null);
    setUfwRaw('');
    setFwPort('');
    setBanIp('');
    setNewCronCmd('');
    setPendingImport(null);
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

  useEffect(() => {
    setF2b(null);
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
          if (res.value.urls) {
            setUrls(res.value.urls);
            setSavedUrls(res.value.urls);
          }
          if (res.value.rules) setRules((prev) => ({ ...prev, ...res.value!.rules }));
        }
      })
      .catch(() => {});
    api
      .getState<{
        target?: 'local' | 'r2' | 's3' | 'oss' | 'cos';
        path?: string;
        byNode?: Record<string, { target: 'local' | 'r2' | 's3' | 'oss' | 'cos'; path: string }>;
      }>('guard_backup')
      .then((res) => {
        if (res.exists && res.value) {
          setBackupStateStore(res.value);
          const perNode = nodeId ? res.value.byNode?.[nodeId] : undefined;
          setRemoteTarget(perNode?.target || res.value.target || 'local');
          setRemotePath(perNode?.path || res.value.path || '/srv/backups');
        } else {
          setRemoteTarget('local');
          setRemotePath('/srv/backups');
        }
      })
      .catch(() => {});
  }, [open, nodeId]);

  const persistAlerts = async (nextUrls = urls, nextRules = rules, showToast = false, label = '') => {
    try {
      await api.setState('guard_alerts', { urls: nextUrls, rules: nextRules });
      if (showToast) toast(`Saved ${label} alert webhook`);
    } catch {
      toast('Failed to save alert settings');
    }
  };

  const persistBackup = async (target = remoteTarget, path = remotePath) => {
    try {
      const nextStore = nodeId
        ? {
            ...backupStateStore,
            byNode: {
              ...(backupStateStore.byNode || {}),
              [nodeId]: { target, path },
            },
          }
        : { ...backupStateStore, target, path };
      await api.setState('guard_backup', nextStore);
      setBackupStateStore(nextStore);
      toast(`Saved ${target.toUpperCase()} target${nodeId ? ` for ${nodeId}` : ''}`);
      if (target === 'local' && node) {
        loadTabData('backup', resolveLocalBackupDir(target, path));
      }
    } catch {
      toast('Failed to save backup settings');
    }
  };

  const loadTabData = async (target: GuardTab, overrideLocalDir?: string) => {
    if (!node) return;
    const reqSig = sig;
    const reqNodeId = node.id;
    const tKey = `${reqSig}:${target}`;
    setLoading(true);
    try {
      if (target === 'fail2ban') {
        const probeCmd = [
          'if ! command -v fail2ban-client >/dev/null 2>&1; then',
          '  echo "STATE:MISSING"',
          'elif ! systemctl is-active --quiet fail2ban 2>/dev/null; then',
          '  echo "STATE:INACTIVE"',
          'elif ! fail2ban-client status sshd >/tmp/.koma-f2b-sshd.$$ 2>/dev/null; then',
          '  rm -f /tmp/.koma-f2b-sshd.$$',
          '  echo "STATE:NO_JAIL"',
          'else',
          '  echo "STATE:ACTIVE"',
          '  echo "MAXRETRY:$(fail2ban-client get sshd maxretry 2>/dev/null || echo 5)"',
          '  echo "FINDTIME:$(fail2ban-client get sshd findtime 2>/dev/null || echo 600)"',
          '  cat /tmp/.koma-f2b-sshd.$$; rm -f /tmp/.koma-f2b-sshd.$$',
          '  echo "===F2B_LOG==="',
          '  if [ -f /var/log/fail2ban.log ]; then',
          '    tail -n 80 /var/log/fail2ban.log',
          '  else',
          '    journalctl -u fail2ban -n 80 --no-pager 2>/dev/null || true',
          '  fi',
          'fi',
        ].join('\n');
        const res = await api.exec(reqNodeId, probeCmd);
        if (activeSigRef.current === reqSig) {
          setF2b(parseFail2BanOutput(res.stdout, res.exit_code, res.stderr));
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      } else if (target === 'firewall') {
        const res = await api.exec(reqNodeId, 'ufw status numbered 2>&1 || iptables -S INPUT | head -n 30');
        if (activeSigRef.current === reqSig) {
          setUfwRaw((res.stdout || res.stderr || '').trim());
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      } else if (target === 'auth') {
        const [rows, f2bBanRes] = await Promise.all([
          api.authLogs(reqNodeId),
          api
            .exec(reqNodeId, 'fail2ban-client status sshd 2>/dev/null | grep -i "Banned IP list:" || true')
            .catch(() => ({ stdout: '', stderr: '', exit_code: 0, duration_ms: 0 })),
        ]);
        if (activeSigRef.current === reqSig) {
          const bl = f2bBanRes.stdout.match(/Banned IP list:\s*(.*)$/i);
          if (bl) {
            const ips = bl[1].trim().split(/\s+/).filter(Boolean);
            setF2b((prev) =>
              prev
                ? { ...prev, bannedIps: ips, curBanned: ips.length }
                : {
                    state: 'active',
                    maxRetry: 5,
                    findTimeSec: 600,
                    curFailed: 0,
                    totalFailed: 0,
                    curBanned: ips.length,
                    totalBanned: ips.length,
                    bannedIps: ips,
                    events: [],
                  },
            );
          }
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
        const bDir = overrideLocalDir || resolveLocalBackupDir(remoteTarget, remotePath);
        const res = await api.exec(reqNodeId, `ls -lh '${bDir}' 2>/dev/null | tail -n +2 || true`);
        if (activeSigRef.current === reqSig) {
          setBackupFiles(res.stdout.split('\n').map((l) => l.trim()).filter(Boolean));
          setLoadedTabs((m) => ({ ...m, [tKey]: true }));
        }
      }
    } catch (e) {
      if (activeSigRef.current === reqSig) {
        // P1-04: Never leave `f2b === null` with `loadedTabs = true` on network/HTTP failure!
        if (target === 'fail2ban') {
          setF2b({
            state: 'error',
            errorMsg: String(e),
            maxRetry: 5,
            findTimeSec: 600,
            curFailed: 0,
            totalFailed: 0,
            curBanned: 0,
            totalBanned: 0,
            bannedIps: [],
            events: [],
          });
        }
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

  const handleEnableFail2Ban = async () => {
    if (!node || !nodeId || enablingF2b) return;
    setEnablingF2b(true);
    try {
      const ensureJail = `mkdir -p /etc/fail2ban/jail.d && printf '[sshd]\\nenabled = true\\n' > /etc/fail2ban/jail.d/koma-sshd.local`;
      const cmd =
        f2b?.state === 'no_jail'
          ? `${ensureJail} && systemctl reload-or-restart fail2ban`
          : f2b?.state === 'inactive'
            ? `${ensureJail} && systemctl enable --now fail2ban && systemctl restart fail2ban`
            : `DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban && ${ensureJail} && systemctl enable --now fail2ban && systemctl restart fail2ban`;
      const res = await api.exec(nodeId, cmd, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        toast('Fail2Ban sshd jail active');
        await loadTabData('fail2ban');
      } else {
        toast(`Fail2Ban setup failed: ${(res.stderr || res.stdout).trim().slice(0, 80)}`);
      }
    } finally {
      setEnablingF2b(false);
    }
  };

  const handleTestPush = async () => {
    const url = (urls[channel] || '').trim();
    if (!url) {
      toast('Enter a webhook URL first');
      return;
    }
    setTestingPush(true);
    try {
      // Do NOT overwrite saved webhook config before testing — only test the draft URL! (P1-30)
      await api.testAlert(channel, url);
      toast(`Test notification sent via ${channel} — click Save to persist`);
    } catch (e) {
      toast(`Push failed: ${String(e)}`);
    } finally {
      setTestingPush(false);
    }
  };

  const applyUfwRule = async () => {
    if (!node || !nodeId || !fwPort.trim()) return;
    const clean = fwPort.trim().replace(/[^0-9a-zA-Z/]/g, '');
    const res = await api.exec(nodeId, `ufw ${fwAction} ${clean}`, nodeTargetFingerprint(node));
    toast(res.exit_code === 0 ? `UFW ${fwAction}: ${clean}` : `UFW failed: ${res.stderr.trim() || 'error'}`);
    setFwPort('');
    loadTabData('firewall');
  };

  const banAddress = async (ip: string) => {
    const clean = ip.trim().replace(/[^0-9a-fA-F:.]/g, '');
    if (!node || !nodeId || clean.length < 3 || busyIp) return;
    setBusyIp(clean);
    try {
      const cmd = `if systemctl is-active --quiet fail2ban 2>/dev/null && fail2ban-client status sshd >/dev/null 2>&1; then fail2ban-client set sshd banip '${clean}'; else ufw insert 1 deny from '${clean}'; fi`;
      const res = await api.exec(nodeId, cmd, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        toast(`Banned ${clean} on ${nodeId}`);
        setBanIp('');
        if (tab === 'fail2ban' || tab === 'auth' || tab === 'firewall') {
          await loadTabData(tab);
        }
      } else {
        toast(`Ban failed: ${(res.stderr || res.stdout).trim().slice(0, 80)}`);
      }
    } finally {
      setBusyIp(null);
    }
  };

  const unbanAddress = async (ip: string) => {
    const clean = ip.trim().replace(/[^0-9a-fA-F:.]/g, '');
    if (!node || !nodeId || clean.length < 3 || busyIp) return;
    setBusyIp(clean);
    try {
      // Strictly unban from Fail2Ban sshd jail ONLY — never delete independent UFW rules! (P1-26)
      const cmd = `fail2ban-client set sshd unbanip '${clean}'`;
      const res = await api.exec(nodeId, cmd, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        toast(`Unbanned ${clean} from Fail2Ban sshd jail`);
        await loadTabData(tab);
      } else {
        toast(`Unban failed: ${(res.stderr || res.stdout || 'not banned in sshd jail').trim().slice(0, 85)}`);
      }
    } finally {
      setBusyIp(null);
    }
  };

  const addCron = async () => {
    if (!node || !nodeId || !newCronCmd.trim()) return;
    const line = `${newCronExpr.trim()} ${newCronCmd.trim()}`;
    const escaped = line.replace(/'/g, `'\\''`);
    const res = await api.exec(
      nodeId,
      `(crontab -l 2>/dev/null; echo '${escaped}') | crontab -`,
      nodeTargetFingerprint(node),
    );
    toast(res.exit_code === 0 ? 'Cron job added' : 'Failed to update crontab');
    setNewCronCmd('');
    loadTabData('cron');
  };

  const runPrune = async (cmd: string, label: string) => {
    if (!node || !nodeId) {
      toast('Connect an SSH host first');
      return;
    }
    const res = await api.exec(nodeId, cmd, nodeTargetFingerprint(node));
    toast(res.exit_code === 0 ? `Pruned ${label}` : `Prune failed: ${(res.stderr || label).trim().slice(0, 60)}`);
  };

  const runBackupNow = async () => {
    if (!node || runningBackup) {
      if (!node) toast('Connect an SSH host first');
      return;
    }
    const cleanDest = remotePath.trim();
    if (remoteTarget !== 'local') {
      if (!cleanDest || cleanDest.startsWith('/') || !cleanDest.includes(':')) {
        toast(`Enter an rclone remote destination like ${remoteTarget}:my-bucket/koma before running offsite sync`);
        return;
      }
    }
    const localDir = resolveLocalBackupDir(remoteTarget, remotePath);
    setRunningBackup(true);
    try {
      const remoteSync =
        remoteTarget !== 'local'
          ? `\nif command -v rclone >/dev/null 2>&1; then rclone copy "$OUT" '${cleanDest.replace(/'/g, '')}'; else echo "ERR_NO_RCLONE" >&2; exit 8; fi`
          : '';
      // Stage into temporary .part archive with EXIT/INT/TERM trap cleanup + honor configured local backup directory (P1-28, P2-04)
      const script = [
        'set -e',
        `mkdir -p '${localDir}'`,
        'SRCS=""',
        'for p in /etc/caddy /etc/nginx /srv/compose /srv/data; do [ -e "$p" ] && SRCS="$SRCS $p"; done',
        'if [ -z "$SRCS" ]; then echo "ERR_NO_SOURCES" >&2; exit 6; fi',
        `OUT="${localDir}/koma-${node.id}-$(date +%Y%m%d-%H%M%S).tar.gz"`,
        'TMP_OUT="${OUT}.part.$$"',
        'trap \'rm -f "$TMP_OUT"\' EXIT INT TERM',
        `tar --exclude='${localDir}' -czf "$TMP_OUT" $SRCS`,
        'if [ ! -s "$TMP_OUT" ] || ! (tar -tzf "$TMP_OUT" 2>/dev/null | head -n 1 | grep -q .); then rm -f "$TMP_OUT"; echo "ERR_EMPTY_ARCHIVE" >&2; exit 7; fi',
        'mv -f "$TMP_OUT" "$OUT"',
        'trap - EXIT INT TERM',
        remoteSync,
        'echo "CREATED:$OUT"',
      ].join('\n');
      const res = await api.exec(node.id, script, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        toast(remoteTarget !== 'local' ? `Snapshot created & synced to ${cleanDest}` : `Snapshot saved in ${localDir}`);
        loadTabData('backup', localDir);
      } else if (res.stderr.includes('ERR_NO_RCLONE')) {
        toast(`Local snapshot saved in ${localDir}, but rclone is not installed for cloud sync`);
        loadTabData('backup', localDir);
      } else if (res.stderr.includes('ERR_NO_SOURCES')) {
        toast('No /etc/caddy, /etc/nginx, /srv/compose, or /srv/data directories found to archive');
      } else {
        toast(`Backup failed: ${(res.stderr || res.stdout || 'tar failed').trim().slice(0, 75)}`);
      }
    } finally {
      setRunningBackup(false);
    }
  };

  const handleStageImportFile = async (file: File) => {
    try {
      const txt = await file.text();
      const parsed = JSON.parse(txt) as Record<string, unknown>;
      if (parsed.schema !== 'koma-bundle-v1') {
        toast('Invalid .koma bundle schema');
        return;
      }
      const nodesArr = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      const stateObj = (parsed.state && typeof parsed.state === 'object' ? parsed.state : {}) as Record<string, unknown>;
      const rel = stateObj.release_projects;
      const projectsCount = Array.isArray(rel)
        ? rel.length
        : rel && typeof rel === 'object'
          ? Object.keys(rel as Record<string, unknown>).length
          : 0;
      setPendingImport({
        fileName: file.name,
        bundle: parsed,
        nodesCount: nodesArr.length,
        projectsCount,
        secretsRedacted: Boolean(parsed.secrets_redacted),
      });
    } catch (e) {
      toast(`Invalid .koma bundle: ${String(e)}`);
    }
  };

  const confirmImportBundle = async (mode: 'merge' | 'replace') => {
    if (!pendingImport || importingBundle) return;
    setImportingBundle(true);
    try {
      const res = await api.importBundle(pendingImport.bundle, mode);
      const skippedNote = res.skipped_nodes ? ` (${res.skipped_nodes} existing kept)` : '';
      toast(
        mode === 'merge'
          ? `Merged ${res.imported_nodes} new host(s)${skippedNote}`
          : `Replaced local workspace (${res.imported_nodes} host(s))`,
      );
      setPendingImport(null);
      onImported();
    } catch (e) {
      toast(`Import failed: ${String(e)}`);
    } finally {
      setImportingBundle(false);
    }
  };

  const bannedSet = new Set(f2b?.bannedIps || []);
  const filteredAuth = authLogs.filter((a) =>
    authFilter === 'all' ? true : authFilter === 'failed' ? a.status === 'FAILED' : a.status === 'ACCEPTED',
  );
  const filteredF2bEvents = (f2b?.events || []).filter((ev) => {
    if (f2bFilter === 'actions') return ev.kind === 'BAN' || ev.kind === 'UNBAN';
    if (f2bFilter === 'probes') return ev.kind === 'FOUND';
    return true;
  });

  const flexTabs = tab === 'fail2ban' || tab === 'firewall' || tab === 'auth' || tab === 'cron';
  const curChan = CHANNELS.find((c) => c.id === channel) || CHANNELS[0];

  return (
    <Modal open={open} title={nodeId ? `Security Guard · ${nodeId}` : 'Security Guard'} onClose={onClose}>
      <div className="flex flex-col flex-1 min-h-0 gap-3.5 text-xs">
        <div className="shrink-0 grid grid-cols-6 gap-1 p-1 rounded-lg border hairline surface-alt w-full">
          {(
            [
              ['fail2ban', 'Fail2Ban'],
              ['auth', 'SSH Auth'],
              ['firewall', 'Firewall'],
              ['alerts', 'Alerts'],
              ['cron', 'Cron'],
              ['backup', 'Backup'],
            ] as [GuardTab, string][]
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => switchTab(k)}
              className={`${tab === k ? 'btn-primary' : 'seg-off'} w-full py-1.5 text-center text-xs cursor-pointer`}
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
          {/* ---------- FAIL2BAN BANNED IPS & LIVE ACTION LOG ---------- */}
          {tab === 'fail2ban' && (
            <>
              {!nodeId ? (
                <div className="flex-1 flex items-center justify-center text-center ink-muted border hairline rounded-xl">
                  Connect an SSH host to inspect Fail2Ban jails and logs
                </div>
              ) : isTabLoading && !f2b ? (
                <TermSkeleton lines={8} className="flex-1 min-h-0" />
              ) : !f2b || f2b.state === 'error' ? (
                <div className="flex-1 border hairline rounded-xl p-6 flex flex-col items-center justify-center text-center space-y-3">
                  <ShieldAlert size={22} className="text-danger" />
                  <div className="space-y-1">
                    <div className="font-semibold text-sm">Unable to query Fail2Ban status on {nodeId}</div>
                    <div className="mono text-[11px] ink-muted max-w-md break-all">
                      {f2b?.errorMsg || 'SSH command failed'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => loadTabData('fail2ban')}
                    className="btn-primary px-4 py-1.5 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <RefreshCw size={11} />
                    <span>Retry</span>
                  </button>
                </div>
              ) : f2b.state !== 'active' ? (
                <div className="flex-1 border hairline rounded-xl p-6 flex flex-col items-center justify-center text-center space-y-3">
                  <ShieldAlert size={22} className="accent" />
                  <div className="space-y-1">
                    <div className="font-semibold text-sm">
                      {f2b.state === 'missing'
                        ? `Fail2Ban is not installed on ${nodeId}`
                        : f2b.state === 'no_jail'
                          ? `Fail2Ban is running, but the sshd jail is not enabled on ${nodeId}`
                          : 'Fail2Ban daemon is stopped'}
                    </div>
                    <div className="ink-muted max-w-sm">
                      {f2b.state === 'no_jail'
                        ? 'Enable the sshd jail so repeated failed SSH logins are actively blocked at the firewall.'
                        : 'Automatically bans brute-force SSH scanners at the kernel firewall layer after repeated failed login attempts.'}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={enablingF2b}
                    onClick={handleEnableFail2Ban}
                    className="btn-accent px-4 py-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {enablingF2b
                      ? 'Enabling…'
                      : f2b.state === 'missing'
                        ? 'Install & Enable Fail2Ban'
                        : f2b.state === 'no_jail'
                          ? 'Enable sshd Jail'
                          : 'Start Fail2Ban'}
                  </button>
                </div>
              ) : (
                <>
                  {/* Top Summary Strip + Manual Ban Input */}
                  <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-4 flex-wrap">
                      <span className="inline-flex items-center gap-1.5 font-semibold">
                        <ShieldCheck size={14} className="text-ok" />
                        <span>sshd jail</span>
                      </span>
                      <span className="mono text-[11px] ink-soft">
                        Banned now: <b className="ink">{f2b?.curBanned ?? 0}</b>
                      </span>
                      <span className="mono text-[11px] ink-soft">
                        Total banned: <b className="ink">{f2b?.totalBanned ?? 0}</b>
                      </span>
                      <span className="mono text-[11px] ink-soft">
                        Probes caught: <b className="ink">{f2b?.totalFailed ?? 0}</b>
                      </span>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <input
                        value={banIp}
                        onChange={(e) => setBanIp(e.target.value)}
                        placeholder="Ban IP…"
                        className="w-32 px-2.5 py-1 rounded-lg mono text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                      />
                      <button
                        type="button"
                        disabled={!banIp.trim() || Boolean(busyIp)}
                        onClick={() => banAddress(banIp)}
                        className="btn-accent px-2.5 py-1 text-[11px] cursor-pointer disabled:opacity-45"
                      >
                        Ban
                      </button>
                      <button
                        type="button"
                        onClick={() => loadTabData('fail2ban')}
                        title="Refresh Fail2Ban status & logs"
                        className="btn-ghost p-1.5 cursor-pointer"
                      >
                        <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
                      </button>
                    </div>
                  </div>

                  {/* Active Banned IP Chips + Unban */}
                  <div className="shrink-0 p-3 rounded-xl border hairline surface space-y-2">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold">Currently Banned IPs ({f2b?.bannedIps.length ?? 0})</span>
                      <span className="ink-muted">
                        Auto-bans after {f2b?.maxRetry ?? 5} failed attempts within{' '}
                        {formatWindowDuration(f2b?.findTimeSec ?? 600)}
                      </span>
                    </div>
                    {!f2b || f2b.bannedIps.length === 0 ? (
                      <div className="text-[11px] ink-muted py-1">
                        No active IP bans right now — click <b>Ban</b> on any probe below to block immediately.
                      </div>
                    ) : (
                      <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
                        {f2b.bannedIps.map((ip) => (
                          <span
                            key={ip}
                            className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg surface-alt border hairline mono text-[11px]"
                          >
                            <span className="dot-danger" />
                            <span className="font-semibold">{ip}</span>
                            <button
                              type="button"
                              disabled={busyIp === ip}
                              onClick={() => unbanAddress(ip)}
                              className="text-[10px] ink-muted hover:ink underline cursor-pointer"
                            >
                              {busyIp === ip ? '…' : 'Unban'}
                            </button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Live /var/log/fail2ban.log Event & Action Stream */}
                  <div className="flex-1 min-h-0 border hairline rounded-xl flex flex-col overflow-hidden surface">
                    <div className="shrink-0 px-3.5 py-2 surface-alt border-b hairline flex items-center justify-between gap-2">
                      <span className="font-semibold text-[11px]">Fail2Ban Log &amp; Ban History (/var/log/fail2ban.log)</span>
                      <div className="inline-flex items-center gap-1 text-[11px]">
                        {(
                          [
                            ['all', 'All'],
                            ['actions', 'Ban / Unban'],
                            ['probes', 'Probes'],
                          ] as const
                        ).map(([k, lbl]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => setF2bFilter(k)}
                            className={`${f2bFilter === k ? 'btn-primary' : 'seg-off'} px-2 py-0.5 rounded text-[10px] cursor-pointer`}
                          >
                            {lbl}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="flex-1 min-h-0 overflow-y-auto divide-y divide-[var(--line)] mono text-[11px]">
                      {filteredF2bEvents.length === 0 ? (
                        <div className="py-8 text-center ink-muted">No matching Fail2Ban log entries yet</div>
                      ) : (
                        filteredF2bEvents.map((ev, idx) => {
                          const isBanned = ev.ip ? bannedSet.has(ev.ip) : false;
                          return (
                            <div
                              key={`${ev.time}-${ev.ip}-${idx}`}
                              className="px-3.5 py-2 flex items-center justify-between gap-3 hover:bg-[var(--surface-alt)]"
                            >
                              <div className="flex items-center gap-2.5 min-w-0 flex-1">
                                <span className="ink-muted shrink-0 w-28">{ev.time || '—'}</span>
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 ${
                                    ev.kind === 'BAN'
                                      ? 'btn-danger'
                                      : ev.kind === 'UNBAN'
                                        ? 'bg-ok-soft'
                                        : ev.kind === 'FOUND'
                                          ? 'bg-accent-soft'
                                          : 'surface-alt ink-muted'
                                  }`}
                                >
                                  {ev.kind}
                                </span>
                                {ev.ip ? (
                                  <span className="font-semibold shrink-0">{ev.ip}</span>
                                ) : (
                                  <span className="ink-soft truncate" title={ev.raw}>
                                    {ev.raw}
                                  </span>
                                )}
                              </div>

                              {ev.ip && (
                                <div className="shrink-0">
                                  {isBanned ? (
                                    <button
                                      type="button"
                                      disabled={busyIp === ev.ip}
                                      onClick={() => unbanAddress(ev.ip)}
                                      className="btn-ghost px-2 py-0.5 text-[10px] cursor-pointer"
                                    >
                                      {busyIp === ev.ip ? '…' : 'Unban'}
                                    </button>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={busyIp === ev.ip}
                                      onClick={() => banAddress(ev.ip)}
                                      className="btn-ghost px-2 py-0.5 text-[10px] cursor-pointer"
                                    >
                                      {busyIp === ev.ip ? '…' : 'Ban'}
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          {/* ---------- SSH AUTH LOGIN & BRUTE-FORCE LOGS ---------- */}
          {tab === 'auth' && (
            <>
              <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
                  {(
                    [
                      ['all', 'All'],
                      ['failed', 'Failed'],
                      ['accepted', 'Accepted'],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setAuthFilter(k)}
                      className={`${authFilter === k ? 'btn-primary' : 'seg-off'} px-3 py-1 text-center text-xs cursor-pointer`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => loadTabData('auth')}
                  className="btn-ghost px-2.5 py-1 text-xs inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw size={11} className={loading ? 'animate-spin' : ''} />
                  <span>Refresh</span>
                </button>
              </div>
              <div className="flex-1 min-h-0 border hairline rounded-xl divide-y divide-[var(--line)] overflow-y-auto mono text-[11px]">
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
                  <div className="py-10 text-center ink-muted">
                    {!nodeId ? 'Connect an SSH host to inspect auth logs' : 'No SSH authentication records'}
                  </div>
                ) : (
                  filteredAuth.map((a, idx) => {
                    const alreadyBanned = bannedSet.has(a.ip);
                    return (
                      <div key={`${a.ip}-${idx}`} className="px-3.5 py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className={a.status === 'FAILED' ? 'dot-focus' : 'dot-healthy'} />
                            <span className="font-semibold">{a.ip}</span>
                            <span
                              className={`text-[10px] font-semibold px-1.5 py-0.5 rounded ${
                                a.status === 'FAILED' ? 'bg-accent-soft' : 'bg-ok-soft'
                              }`}
                            >
                              {a.status === 'FAILED' ? 'Failed' : 'Accepted'}
                            </span>
                            <span className="text-[11px] ink-muted">{a.user}</span>
                          </div>
                          <div className="text-[10px] ink-muted pl-4 mt-0.5 truncate" title={a.raw}>
                            {a.raw}
                          </div>
                        </div>
                        {alreadyBanned ? (
                          <button
                            type="button"
                            disabled={busyIp === a.ip}
                            onClick={() => unbanAddress(a.ip)}
                            className="btn-ghost px-2.5 py-1 text-[11px] shrink-0 cursor-pointer"
                          >
                            Unban
                          </button>
                        ) : (
                          <button
                            type="button"
                            disabled={busyIp === a.ip}
                            onClick={() => banAddress(a.ip)}
                            className={`${a.status === 'FAILED' ? 'btn-accent' : 'btn-ghost'} px-3 py-1 text-[11px] shrink-0 cursor-pointer`}
                          >
                            {busyIp === a.ip ? '…' : 'Ban'}
                          </button>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </>
          )}

          {/* ---------- UFW / IPTABLES FIREWALL ---------- */}
          {tab === 'firewall' && (
            <>
              <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5">
                  <input
                    value={fwPort}
                    onChange={(e) => setFwPort(e.target.value)}
                    placeholder="8080/tcp"
                    className="w-28 px-2.5 py-1 rounded-lg mono text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => setFwAction((a) => (a === 'allow' ? 'deny' : 'allow'))}
                    className={`${fwAction === 'allow' ? 'btn-primary' : 'btn-accent'} px-2.5 py-1 text-[11px] capitalize cursor-pointer`}
                  >
                    {fwAction}
                  </button>
                  <button
                    type="button"
                    onClick={applyUfwRule}
                    className="btn-ghost px-2.5 py-1 text-[11px] cursor-pointer"
                  >
                    + Rule
                  </button>
                </div>
                <div className="flex items-center gap-1.5">
                  <input
                    value={banIp}
                    onChange={(e) => setBanIp(e.target.value)}
                    placeholder="IP to ban"
                    className="w-32 px-2.5 py-1 rounded-lg mono text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => banAddress(banIp)}
                    className="btn-accent px-3 py-1 text-[11px] cursor-pointer"
                  >
                    Ban
                  </button>
                </div>
              </div>
              {!nodeId ? (
                <pre
                  className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto mono text-[11px] leading-5 whitespace-pre-wrap"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  Connect an SSH host to inspect live UFW / iptables rules
                </pre>
              ) : isTabLoading && !ufwRaw ? (
                <TermSkeleton lines={7} className="flex-1 min-h-0 p-4 rounded-xl border hairline" />
              ) : (
                <pre
                  className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto mono text-[11px] leading-5 whitespace-pre-wrap"
                  style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                >
                  {ufwRaw || 'UFW inactive (cloud Security Group & Fail2Ban handle inbound filtering)'}
                </pre>
              )}
            </>
          )}

          {/* ---------- WEBHOOK ALERTS ---------- */}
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
                        className={`${channel === c.id ? 'btn-primary' : 'btn-ghost'} px-3 py-1.5 text-xs cursor-pointer`}
                      >
                        {c.label}
                      </button>
                    ))}
                  </div>
                  <span className="mono text-[11px] ink-muted">60s monitor loop</span>
                </div>
                <div className="flex gap-2">
                  <input
                    value={urls[channel] || ''}
                    onChange={(e) => setUrls({ ...urls, [channel]: e.target.value })}
                    placeholder={curChan.ph}
                    className="flex-1 px-3 py-1.5 rounded-lg mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    disabled={testingPush}
                    onClick={handleTestPush}
                    className="btn-ghost px-3 py-1.5 text-xs shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    {testingPush ? 'Sending…' : 'Test'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      // P2-01 & P2-02: Trim current channel URL and ONLY persist the active channel onto savedUrls so unsaved drafts on other channels are never committed!
                      const trimmedCur = (urls[channel] || '').trim();
                      const nextSaved = { ...savedUrls, [channel]: trimmedCur };
                      setUrls((prev) => ({ ...prev, [channel]: trimmedCur }));
                      setSavedUrls(nextSaved);
                      persistAlerts(nextSaved, rules, true, curChan.label);
                    }}
                    className="btn-accent px-4 py-1.5 text-xs shrink-0 cursor-pointer"
                  >
                    Save
                  </button>
                </div>
              </div>
              <div className="border hairline rounded-xl px-3.5 divide-y divide-[var(--line)]">
                {(
                  [
                    ['down', 'SSH health check failure (3 consecutive)', '60s'],
                    ['disk', 'Disk usage > 85%', '60s'],
                    ['mem', 'Memory usage > 90% (3 consecutive)', '60s'],
                    ['sshBan', 'SSH failed logins ≥ 5 in window', '60s'],
                  ] as const
                ).map(([k, desc, freq]) => (
                  <div key={k} className="py-2.5 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{desc}</span>
                      <span className="mono text-[11px] ink-muted">{freq}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const next = { ...rules, [k]: !rules[k] };
                        setRules(next);
                        persistAlerts(savedUrls, next, false);
                      }}
                      className={`${rules[k] ? 'btn-accent' : 'btn-ghost'} w-14 py-1 text-center text-xs cursor-pointer`}
                    >
                      {rules[k] ? 'On' : 'Off'}
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}

          {/* ---------- CRONTAB ---------- */}
          {tab === 'cron' && (
            <>
              <div className="flex-1 min-h-0 border hairline rounded-xl divide-y divide-[var(--line)] overflow-y-auto mono text-[11px]">
                {isTabLoading && cronLines.length === 0 ? (
                  [0, 1, 2, 3].map((i) => (
                    <div key={i} className="px-3.5 py-3">
                      <span className="skel block h-3.5" style={{ width: `${45 + ((i * 17) % 40)}%` }} />
                    </div>
                  ))
                ) : cronLines.length === 0 ? (
                  <div className="py-10 text-center ink-muted">
                    {!nodeId ? 'Connect an SSH host first' : 'No crontab entries on host'}
                  </div>
                ) : (
                  cronLines.map((line, i) => (
                    <div key={i} className="px-3.5 py-2.5 flex items-center justify-between gap-2">
                      <span className="font-medium truncate" title={line}>
                        {line}
                      </span>
                    </div>
                  ))
                )}
              </div>
              <div className="shrink-0 p-3 rounded-xl surface-alt border hairline grid grid-cols-12 gap-2 mono">
                <input
                  value={newCronExpr}
                  onChange={(e) => setNewCronExpr(e.target.value)}
                  placeholder="0 3 * * *"
                  className="col-span-3 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <input
                  value={newCronCmd}
                  onChange={(e) => setNewCronCmd(e.target.value)}
                  placeholder="/usr/bin/command"
                  className="col-span-7 px-2.5 py-1.5 rounded-lg text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={addCron}
                  className="col-span-2 btn-accent py-1.5 text-center text-xs cursor-pointer"
                >
                  + Add
                </button>
              </div>
            </>
          )}

          {/* ---------- BACKUP & CLEANUP ---------- */}
          {tab === 'backup' && (
            <>
              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold">Server Snapshot &amp; Offsite Sync</span>
                  <div className="inline-flex gap-1">
                    {(['local', 'r2', 's3', 'oss', 'cos'] as const).map((k) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setRemoteTarget(k)}
                        className={`${remoteTarget === k ? 'btn-primary' : 'btn-ghost'} px-2.5 py-0.5 text-[11px] uppercase cursor-pointer`}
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
                    className="flex-1 px-2.5 py-1.5 rounded-lg mono text-[11px] surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => persistBackup(remoteTarget, remotePath)}
                    className="btn-ghost px-3 py-1.5 text-xs cursor-pointer"
                  >
                    Save
                  </button>
                  <button
                    type="button"
                    disabled={runningBackup || !nodeId}
                    onClick={runBackupNow}
                    className="btn-accent px-3 py-1.5 text-xs cursor-pointer disabled:opacity-45"
                  >
                    {runningBackup ? 'Running…' : 'Run Snapshot'}
                  </button>
                </div>
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-semibold block">KOMA Migration Bundle (.koma)</span>
                    <span className="text-[11px] ink-muted">
                      Exports hosts, release projects &amp; proxy routes (secrets redacted by default)
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="inline-flex items-center gap-1.5 text-[11px] ink-soft cursor-pointer mr-1">
                      <input
                        type="checkbox"
                        checked={includeExportSecrets}
                        onChange={(e) => setIncludeExportSecrets(e.target.checked)}
                      />
                      <span>Include secrets</span>
                    </label>
                    <input
                      ref={importInputRef}
                      type="file"
                      accept=".json,.koma"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) handleStageImportFile(f);
                        e.target.value = '';
                      }}
                    />
                    <button
                      type="button"
                      onClick={() => importInputRef.current?.click()}
                      className="btn-ghost px-2.5 py-1 text-xs cursor-pointer"
                    >
                      Import
                    </button>
                    <a
                      href={api.exportBundleUrl(includeExportSecrets)}
                      download="koma-migration.koma.json"
                      className="btn-primary px-2.5 py-1 text-xs cursor-pointer"
                    >
                      Export
                    </a>
                  </div>
                </div>

                {pendingImport && (
                  <div className="p-3 rounded-lg surface border border-[var(--accent)] space-y-2 text-[11px]">
                    <div className="font-semibold">
                      Ready to import <span className="mono">{pendingImport.fileName}</span> ({pendingImport.nodesCount}{' '}
                      host(s), {pendingImport.projectsCount} release project(s)
                      {pendingImport.secretsRedacted ? ' · secrets redacted' : ' · includes secrets'})
                    </div>
                    <div className="ink-muted">
                      <b>Merge</b> adds new hosts &amp; projects while preserving all existing local entries.{' '}
                      <b>Replace</b> overwrites matching hosts &amp; project lists.
                    </div>
                    <div className="flex items-center justify-end gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => setPendingImport(null)}
                        className="btn-ghost px-2.5 py-1 cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={importingBundle}
                        onClick={() => confirmImportBundle('replace')}
                        className="btn-danger px-2.5 py-1 cursor-pointer disabled:opacity-50"
                      >
                        Replace Local
                      </button>
                      <button
                        type="button"
                        disabled={importingBundle}
                        onClick={() => confirmImportBundle('merge')}
                        className="btn-accent px-3 py-1 cursor-pointer disabled:opacity-50"
                      >
                        {importingBundle ? 'Importing…' : 'Merge (Safe)'}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <span className="font-semibold block">Disk Cleanup</span>
                <div className="divide-y divide-[var(--line)] border-t hairline">
                  {[
                    ['Systemd journal logs', 'journalctl --vacuum-size=100M'],
                    ['Unused Podman images', 'podman image prune -f'],
                    ['Unused Docker images', 'docker image prune -f'],
                    ['APT package cache', 'apt-get clean'],
                  ].map(([lbl, cmd]) => (
                    <div key={lbl} className="py-1.5 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <span className="font-medium">{lbl}</span>
                        <span className="mono text-[11px] ink-muted ml-2">{cmd}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => runPrune(cmd, lbl)}
                        className="btn-ghost px-2.5 py-0.5 text-xs cursor-pointer shrink-0"
                      >
                        Prune
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-3 rounded-xl surface-alt border hairline space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold mono text-xs">
                    {resolveLocalBackupDir(remoteTarget, remotePath)} ({backupFiles.length})
                  </span>
                  <button
                    type="button"
                    onClick={() => loadTabData('backup')}
                    className="btn-ghost px-2.5 py-0.5 text-xs cursor-pointer"
                  >
                    Refresh
                  </button>
                </div>
                <div className="divide-y divide-[var(--line)] border-t hairline mono">
                  {isTabLoading && backupFiles.length === 0 ? (
                    [0, 1].map((i) => (
                      <div key={i} className="py-2">
                        <span className="skel block h-3 w-52" />
                      </div>
                    ))
                  ) : backupFiles.length === 0 ? (
                    <div className="py-4 text-center ink-muted text-[11px]">
                      No snapshots in {resolveLocalBackupDir(remoteTarget, remotePath)}
                    </div>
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
