import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy, Eye, EyeOff, KeyRound, Plus, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import { nodeSignature, nodeTargetFingerprint, type ContainerInfo, type NodeItem } from '../types/koma';

export type ManagedServiceKind = 'mysql' | 'postgres' | 'redis' | 'rabbitmq' | 'minio';
type AccountRoleTier = 'app' | 'admin';

export function detectManagedKind(c: Pick<ContainerInfo, 'name' | 'image'>): ManagedServiceKind | null {
  const s = `${c.name} ${c.image}`.toLowerCase();
  if (/\b(mysql|mariadb)/.test(s)) return 'mysql';
  if (/\b(postgres|pgvector|pg1[0-9])/.test(s)) return 'postgres';
  if (/\b(redis|valkey)/.test(s)) return 'redis';
  if (/\brabbitmq/.test(s)) return 'rabbitmq';
  if (/\bminio/.test(s)) return 'minio';
  return null;
}

function generateStrongSecret(len = 18): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => alphabet[b % alphabet.length]).join('');
}

const SAFE_PASS_RE = /^[A-Za-z0-9@#%^&*()_+\-=.,:?/~!]{6,64}$/;

function validateAccountUsername(raw: string, kind: ManagedServiceKind): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return 'Enter a username';
  if (trimmed.length > 32) return 'Username must be 32 characters or fewer';
  if (kind === 'postgres') {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed)) {
      return 'PostgreSQL usernames may only contain letters, numbers, and underscores (starting with a letter or _)';
    }
  } else if (!/^[a-zA-Z0-9_.-]+$/.test(trimmed)) {
    return 'Username may only contain letters, numbers, underscores, dots, or hyphens';
  }
  return null;
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function isSensitiveEnvKey(k: string): boolean {
  return /(PASS|PWD|SECRET|TOKEN|KEY|AUTH)/i.test(k);
}

interface InspectMount {
  Type?: string;
  Name?: string;
  Source?: string;
  Destination?: string;
  Target?: string;
  RW?: boolean;
  Mode?: string;
}

interface InspectJson {
  Id?: string;
  Created?: string;
  Name?: string;
  Config?: {
    Image?: string;
    Env?: string[];
    Cmd?: string[];
  };
  Mounts?: InspectMount[];
  HostConfig?: {
    Binds?: string[];
    PortBindings?: Record<string, Array<{ HostIp?: string; HostPort?: string }> | null>;
    RestartPolicy?: { Name?: string };
  };
  NetworkSettings?: {
    Networks?: Record<string, unknown>;
  };
}

interface ParsedContainerState {
  targetKey: string;
  containerId: string;
  kind: ManagedServiceKind | null;
  image: string;
  host: string;
  portsLabel: string;
  primaryPort: string;
  username: string;
  usernameNote?: string;
  password: string;
  users: { name: string; role: string }[];
  databases: string[];
  hasPersistentDataMount: boolean;
  envList: { k: string; v: string; secret: boolean }[];
  mounts: string[];
  networks: string[];
  rawInspect: InspectJson;
}

const SKIP_BASE_ENV = new Set(['PATH', 'HOSTNAME', 'HOME', 'TERM', 'container']);

interface ContainerAccessModalProps {
  open: boolean;
  runtime: 'podman' | 'docker';
  node: NodeItem | null;
  container: ContainerInfo | null;
  onClose: () => void;
  onChanged?: () => void;
  toast: (msg: string) => void;
}

export function ContainerAccessModal({
  open,
  runtime,
  node,
  container,
  onClose,
  onChanged,
  toast,
}: ContainerAccessModalProps) {
  const sig = nodeSignature(node);
  const targetKey = open && node && container ? `${sig}|${runtime}|${container.name}` : '';

  const [tab, setTab] = useState<'connection' | 'accounts'>('connection');
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [info, setInfo] = useState<ParsedContainerState | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [revealedEnvKeys, setRevealedEnvKeys] = useState<Record<string, boolean>>({});

  // Primary password update state — NEVER pre-filled with existing password
  const [newAdminPass, setNewAdminPass] = useState('');
  const [showNewAdminPass, setShowNewAdminPass] = useState(false);
  const [updatingPass, setUpdatingPass] = useState(false);
  const [rotationVerifyMsg, setRotationVerifyMsg] = useState<string | null>(null);
  const [rotationEphemeral, setRotationEphemeral] = useState(false);
  const [needsEphemeralConfirm, setNeedsEphemeralConfirm] = useState(false);
  const [confirmEphemeralRedis, setConfirmEphemeralRedis] = useState(false);

  // Secondary account creation state
  const [newUserName, setNewUserName] = useState('');
  const [newUserPass, setNewUserPass] = useState('');
  const [newUserTier, setNewUserTier] = useState<AccountRoleTier>('app');
  const [mysqlTargetDb, setMysqlTargetDb] = useState('');
  const [allowUpdateExistingUser, setAllowUpdateExistingUser] = useState(false);
  const [creatingUser, setCreatingUser] = useState(false);

  const reqSeqRef = useRef(0);
  const activeTargetRef = useRef(targetKey);
  activeTargetRef.current = targetKey;

  const copyText = (val: string, label: string) => {
    navigator.clipboard
      ?.writeText(val)
      .then(() => toast(`Copied ${label}`))
      .catch(() => toast('Clipboard permission denied'));
  };

  const loadContainerDetails = async () => {
    if (!node || !container) return;
    const reqTarget = `${nodeSignature(node)}|${runtime}|${container.name}`;
    const mySeq = ++reqSeqRef.current;
    const reqNodeId = node.id;
    const cName = container.name.replace(/[^a-zA-Z0-9._-]/g, '');
    const credOverridePath = `/var/lib/koma/creds/${runtime}-${cName}.pass`;

    setLoading(true);
    setLoadError(null);
    try {
      const [inspectRes, overrideRes] = await Promise.all([
        api.exec(reqNodeId, `${runtime} inspect ${shellSingleQuote(cName)}`),
        api
          .exec(
            reqNodeId,
            `if [ -f ${shellSingleQuote(credOverridePath)} ]; then echo "MTIME:$(stat -c %Y ${shellSingleQuote(credOverridePath)} 2>/dev/null || echo 0)"; cat ${shellSingleQuote(credOverridePath)}; fi`,
          )
          .catch(() => ({ stdout: '', stderr: '', exit_code: 0, duration_ms: 0 })),
      ]);

      if (activeTargetRef.current !== reqTarget || reqSeqRef.current !== mySeq) return;
      if (inspectRes.exit_code !== 0) {
        const errMsg = (inspectRes.stderr || inspectRes.stdout || `Failed to inspect ${container.name}`).trim();
        setLoadError(errMsg);
        toast(`Failed to inspect ${container.name}`);
        setLoading(false);
        return;
      }

      const arr = JSON.parse(inspectRes.stdout) as InspectJson[];
      const raw = arr[0] || {};
      const containerId = (raw.Id || '').trim();
      const cfg = raw.Config || {};
      const envs = cfg.Env || [];
      const cmds = cfg.Cmd || [];
      const kind = detectManagedKind(container);

      const findEnv = (key: string) => {
        const hit = envs.find((e) => e.startsWith(`${key}=`));
        return hit ? hit.slice(key.length + 1) : '';
      };

      const pb = raw.HostConfig?.PortBindings || {};
      const hostPorts: string[] = [];
      for (const [cPort, bindings] of Object.entries(pb)) {
        for (const b of bindings || []) {
          if (b?.HostPort) {
            hostPorts.push(`${b.HostPort}→${cPort.replace('/tcp', '')}`);
          }
        }
      }
      const primaryPort =
        Object.values(pb)
          .flat()
          .find((b) => b?.HostPort)?.HostPort ||
        (kind === 'mysql'
          ? '3306'
          : kind === 'postgres'
            ? '5432'
            : kind === 'redis'
              ? '6379'
              : kind === 'rabbitmq'
                ? '5672'
                : kind === 'minio'
                  ? '9000'
                  : '');

      // Extract ALL mounts (both `Mounts` from `--mount` / volumes AND `HostConfig.Binds`)
      const mountLabels: string[] = [];
      const mountDestinations: string[] = [];
      if (Array.isArray(raw.Mounts) && raw.Mounts.length > 0) {
        for (const m of raw.Mounts) {
          const src = m.Source || m.Name || m.Type || 'mount';
          const dst = m.Destination || m.Target || '';
          const ro = m.RW === false ? ':ro' : '';
          if (dst) {
            mountLabels.push(`${src}:${dst}${ro}`);
            if (m.Type !== 'tmpfs') mountDestinations.push(dst.replace(/\/+$/, '') || '/');
          }
        }
      } else {
        for (const b of raw.HostConfig?.Binds || []) {
          mountLabels.push(b);
          const parts = b.split(':');
          if (parts.length >= 2 && parts[1]) {
            mountDestinations.push(parts[1].replace(/\/+$/, '') || '/');
          }
        }
      }
      const hasPersistentDataMount = mountDestinations.includes('/data');

      const networks = Object.keys(raw.NetworkSettings?.Networks || {});

      const envList = envs
        .map((line) => {
          const eq = line.indexOf('=');
          if (eq <= 0) return null;
          const k = line.slice(0, eq);
          const v = line.slice(eq + 1);
          if (SKIP_BASE_ENV.has(k) || k.endsWith('_VERSION') || k.endsWith('_SHA256') || k.startsWith('GOSU_')) {
            return null;
          }
          return { k, v, secret: isSensitiveEnvKey(k) };
        })
        .filter((x): x is { k: string; v: string; secret: boolean } => x !== null);

      let username = '';
      let usernameNote: string | undefined;
      let password = '';

      if (kind === 'mysql') {
        username = 'root';
        password = findEnv('MYSQL_ROOT_PASSWORD');
      } else if (kind === 'postgres') {
        username = findEnv('POSTGRES_USER') || 'postgres';
        password = findEnv('POSTGRES_PASSWORD');
      } else if (kind === 'redis') {
        username = 'default';
        usernameNote = 'default (or leave empty)';
        const rpIdx = cmds.findIndex((c) => c === '--requirepass');
        if (rpIdx >= 0 && cmds[rpIdx + 1]) {
          password = cmds[rpIdx + 1];
        } else {
          password = findEnv('REDIS_PASSWORD');
        }
      } else if (kind === 'rabbitmq') {
        username = findEnv('RABBITMQ_DEFAULT_USER') || 'admin';
        password = findEnv('RABBITMQ_DEFAULT_PASS');
      } else if (kind === 'minio') {
        username = findEnv('MINIO_ROOT_USER') || 'admin';
        password = findEnv('MINIO_ROOT_PASSWORD');
      }

      // P1-17: Honor `<containerId>:<password>` override when matching current containerId, AND transparently
      // migrate legacy plain-text `.pass` files written by older KOMA versions when newer than container creation!
      const rawOverrideOut = overrideRes.stdout.trim();
      if (rawOverrideOut) {
        let passMtime = 0;
        let savedOverride = rawOverrideOut;
        if (rawOverrideOut.startsWith('MTIME:')) {
          const nl = rawOverrideOut.indexOf('\n');
          if (nl > 0) {
            passMtime = parseInt(rawOverrideOut.slice(6, nl).trim(), 10) || 0;
            savedOverride = rawOverrideOut.slice(nl + 1).trim();
          } else {
            savedOverride = '';
          }
        }
        if (savedOverride && containerId) {
          const colonIdx = savedOverride.indexOf(':');
          const prefixCandidate = colonIdx >= 12 ? savedOverride.slice(0, colonIdx) : '';
          if (prefixCandidate && /^[0-9a-f]{12,64}$/i.test(prefixCandidate)) {
            if (containerId.startsWith(prefixCandidate) || prefixCandidate.startsWith(containerId)) {
              password = savedOverride.slice(colonIdx + 1);
            }
          } else if (colonIdx === -1 && SAFE_PASS_RE.test(savedOverride)) {
            const createdEpoch = raw.Created ? Math.floor(Date.parse(raw.Created) / 1000) || 0 : 0;
            if (createdEpoch === 0 || passMtime === 0 || passMtime + 5 >= createdEpoch) {
              password = savedOverride;
              // Migrate legacy plain-text file to `<containerId>:<password>` in background
              api
                .exec(
                  reqNodeId,
                  `printf '%s:%s' ${shellSingleQuote(containerId)} ${shellSingleQuote(savedOverride)} > ${shellSingleQuote(credOverridePath)} && chmod 600 ${shellSingleQuote(credOverridePath)}`,
                )
                .catch(() => {});
            }
          }
        }
      }

      const users: { name: string; role: string }[] = [];
      const databases: string[] = [];
      if (kind && container.up) {
        let usersCmd = '';
        if (kind === 'mysql' && password) {
          usersCmd = `${runtime} exec -e MYSQL_PWD=${shellSingleQuote(password)} ${shellSingleQuote(cName)} mysql -N -B -uroot -e "SELECT CONCAT('U:', user, ' ', host) FROM mysql.user WHERE user NOT LIKE 'mysql.%' ORDER BY user; SHOW DATABASES;" 2>/dev/null || true`;
        } else if (kind === 'postgres') {
          const pgAdmin = username.replace(/[^a-zA-Z0-9_]/g, '') || 'postgres';
          usersCmd = `${runtime} exec ${shellSingleQuote(cName)} psql -U ${shellSingleQuote(pgAdmin)} -t -A -F '|' -c "SELECT rolname, CASE WHEN rolsuper THEN 'superuser' ELSE 'app' END FROM pg_roles WHERE rolcanlogin ORDER BY rolname;" 2>/dev/null || true`;
        } else if (kind === 'redis' && password) {
          usersCmd = `${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(password)} ${shellSingleQuote(cName)} redis-cli --raw ACL USERS 2>/dev/null || true`;
        } else if (kind === 'rabbitmq') {
          usersCmd = `${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl list_users --no-table-headers --quiet 2>/dev/null || true`;
        }

        if (usersCmd) {
          const uRes = await api.exec(reqNodeId, usersCmd);
          if (activeTargetRef.current !== reqTarget || reqSeqRef.current !== mySeq) return;
          const systemDbs = new Set(['information_schema', 'performance_schema', 'mysql', 'sys']);
          for (const rawLine of uRes.stdout.split('\n')) {
            const line = rawLine.trim();
            if (!line) continue;
            if (kind === 'mysql') {
              if (line.startsWith('U:')) {
                const [u, h] = line.slice(2).trim().split(/\s+/);
                if (u) users.push({ name: u, role: `@${h || '%'}` });
              } else if (!systemDbs.has(line.toLowerCase()) && /^[a-zA-Z0-9_$-]+$/.test(line)) {
                databases.push(line);
              }
            } else if (kind === 'postgres') {
              const [u, role] = line.split('|');
              if (u) users.push({ name: u, role: role || 'app' });
            } else if (kind === 'redis') {
              users.push({ name: line, role: line === 'default' ? 'default ACL' : 'ACL user' });
            } else if (kind === 'rabbitmq') {
              const [u, tags] = line.split(/\t+/);
              if (u && !(u === 'user' && tags === 'tags')) {
                users.push({ name: u, role: tags || 'app' });
              }
            }
          }
        } else if (kind === 'minio') {
          users.push({ name: username, role: 'root admin' });
        }
      }

      if (kind === 'mysql') {
        setMysqlTargetDb((prev) => (prev && prev !== '*' ? prev : databases[0] || 'app_db'));
      }

      setInfo({
        targetKey: reqTarget,
        containerId,
        kind,
        image: cfg.Image || container.image,
        host: '127.0.0.1',
        portsLabel: hostPorts.join(', ') || primaryPort || '—',
        primaryPort,
        username,
        usernameNote,
        password,
        users,
        databases,
        hasPersistentDataMount,
        envList,
        mounts: mountLabels,
        networks,
        rawInspect: raw,
      });
    } catch (e) {
      if (activeTargetRef.current === reqTarget && reqSeqRef.current === mySeq) {
        setLoadError(String(e));
        toast(`Inspect failed: ${String(e)}`);
      }
    } finally {
      if (activeTargetRef.current === reqTarget && reqSeqRef.current === mySeq) {
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    reqSeqRef.current += 1;
    if (open && node && container) {
      setTab('connection');
      setInfo(null);
      setLoadError(null);
      setShowPass(false);
      setRevealedEnvKeys({});
      setNewAdminPass('');
      setShowNewAdminPass(false);
      setRotationVerifyMsg(null);
      setRotationEphemeral(false);
      setNeedsEphemeralConfirm(false);
      setConfirmEphemeralRedis(false);
      setNewUserName('');
      setNewUserPass(generateStrongSecret(16));
      setNewUserTier('app');
      setMysqlTargetDb('');
      setAllowUpdateExistingUser(false);
      loadContainerDetails();
    }
  }, [open, sig, container?.name, runtime]);

  const handleUpdatePrimaryPassword = async () => {
    if (!node || !container || !info || !info.kind || updatingPass) return;
    if (info.targetKey !== targetKey) {
      toast('Target container changed — reopen modal and retry');
      return;
    }
    const nextPw = newAdminPass.trim();
    if (!SAFE_PASS_RE.test(nextPw)) {
      toast('Password must be 6–64 chars using letters, digits, or @#%^&*()_+-=.,:?/~!');
      return;
    }
    const cName = container.name.replace(/[^a-zA-Z0-9._-]/g, '');

    setUpdatingPass(true);
    setRotationVerifyMsg(null);
    try {
      // P0-06, P1-18, P2-05: Execute via Rust ops container password engine (verifies actual runtime data directory, preserves labels, and reports honest ephemeral status!)
      const resp = await api.rotateContainerPasswordOps(
        node.id,
        {
          runtime,
          container_name: cName,
          kind: info.kind,
          username: info.username,
          old_password: info.password,
          new_password: nextPw,
          allow_ephemeral_redis: confirmEphemeralRedis,
        },
        nodeTargetFingerprint(node),
      );
      setNewAdminPass('');
      setNeedsEphemeralConfirm(false);
      setConfirmEphemeralRedis(false);
      setRotationEphemeral(resp.mode === 'ephemeral_live');
      setRotationVerifyMsg(resp.message);
      toast(
        resp.mode === 'ephemeral_live'
          ? `Applied temporary live password to ${container.name}`
          : `Updated ${container.name} password`,
      );
      onChanged?.();
      await loadContainerDetails();
    } catch (e) {
      const msg = String(e);
      if (msg.includes('ERR_EPHEMERAL_REDIS')) {
        setNeedsEphemeralConfirm(true);
        toast('Confirm temporary live session password rotation for ephemeral Redis container');
      } else {
        toast(`Password update failed: ${msg.replace(/^Error:\s*/i, '').slice(0, 105)}`);
      }
    } finally {
      setUpdatingPass(false);
    }
  };

  const handleCreateServiceUser = async () => {
    if (!node || !container || !info || !info.kind || creatingUser) return;
    if (info.targetKey !== targetKey) {
      toast('Target container changed — reopen modal and retry');
      return;
    }
    const nameErr = validateAccountUsername(newUserName, info.kind);
    if (nameErr) {
      toast(nameErr);
      return;
    }
    const uName = newUserName.trim();
    const uPass = newUserPass.trim();
    if (!SAFE_PASS_RE.test(uPass)) {
      toast('Password must be 6–64 chars using letters, digits, or @#%^&*()_+-=.,:?/~!');
      return;
    }
    const alreadyExists = info.users.some((u) => u.name.toLowerCase() === uName.toLowerCase());
    if (alreadyExists && !allowUpdateExistingUser) {
      toast(`Account '${uName}' already exists — check "Allow updating existing user" to modify it`);
      return;
    }

    const cName = container.name.replace(/[^a-zA-Z0-9._-]/g, '');
    const isAdmin = newUserTier === 'admin';
    const cleanTargetDb = mysqlTargetDb.trim();
    if (info.kind === 'mysql' && !isAdmin) {
      if (!cleanTargetDb || cleanTargetDb === '*' || !/^[a-zA-Z0-9_$-]+$/.test(cleanTargetDb)) {
        toast('Specify a target MySQL database name (letters, digits, _, $) for App User');
        return;
      }
    }
    setCreatingUser(true);

    try {
      // P1-16, P1-19, P1-20: Execute via Rust ops user management endpoint (single-quoted SQL escaping, zero shell backtick evaluation!)
      await api.upsertContainerUserOps(
        node.id,
        {
          runtime,
          container_name: cName,
          kind: info.kind,
          admin_user: info.username,
          admin_password: info.password,
          username: uName,
          password: uPass,
          tier: newUserTier,
          target_db: cleanTargetDb,
          allow_update_existing: allowUpdateExistingUser,
        },
        nodeTargetFingerprint(node),
      );
      toast(`${alreadyExists ? 'Updated' : 'Created'} ${isAdmin ? 'admin' : 'app'} account '${uName}'`);
      setNewUserName('');
      setAllowUpdateExistingUser(false);
      await loadContainerDetails();
    } catch (e) {
      toast(`User update failed: ${String(e).replace(/^Error:\s*/i, '').slice(0, 95)}`);
    } finally {
      setCreatingUser(false);
    }
  };

  const sshKeyPath = node?.key_path || '~/.ssh/id_ed25519';
  const restartsOnPasswordChange =
    (info?.kind === 'redis' && info.hasPersistentDataMount) || info?.kind === 'minio';
  const titleText = container
    ? info?.kind
      ? `${container.name} · Access`
      : `${container.name} · Environment & Mounts`
    : 'Container Access';

  return (
    <Modal open={open} title={titleText} onClose={onClose}>
      {loadError && !loading ? (
        <div className="p-6 rounded-xl border hairline surface-alt text-xs space-y-3">
          <div className="flex items-center gap-2 font-semibold text-danger">
            <AlertTriangle size={14} />
            <span>Failed to inspect container</span>
          </div>
          <div className="mono text-[11px] ink-muted break-all">{loadError}</div>
          <div className="flex justify-end">
            <button
              type="button"
              onClick={loadContainerDetails}
              className="btn-primary px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw size={11} />
              <span>Retry</span>
            </button>
          </div>
        </div>
      ) : loading || !info || !container || info.targetKey !== targetKey ? (
        <TermSkeleton lines={6} />
      ) : info.kind ? (
        <div className="space-y-4 text-xs">
          {/* Separate Read-only Connection view from Account/Password mutations */}
          <div className="flex items-center justify-between gap-2">
            <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface-alt">
              <button
                type="button"
                onClick={() => setTab('connection')}
                className={`${tab === 'connection' ? 'btn-primary' : 'seg-off'} px-3 py-1 text-xs cursor-pointer`}
              >
                Connection
              </button>
              <button
                type="button"
                onClick={() => setTab('accounts')}
                className={`${tab === 'accounts' ? 'btn-primary' : 'seg-off'} px-3 py-1 text-xs cursor-pointer`}
              >
                Accounts &amp; Password ({info.users.length})
              </button>
            </div>
            <button
              type="button"
              onClick={loadContainerDetails}
              className="btn-ghost px-2.5 py-1 text-[11px] inline-flex items-center gap-1 cursor-pointer"
            >
              <RefreshCw size={11} />
              <span>Refresh</span>
            </button>
          </div>

          {tab === 'connection' ? (
            <div className="space-y-3.5">
              {/* 1. Read-Only Service Credentials */}
              <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
                <div className="font-semibold flex items-center gap-1.5">
                  <ShieldCheck size={13} className="text-ok" />
                  <span>Service Credentials</span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 mono text-[11px]">
                  <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[10px] ink-muted">Host (via SSH Tunnel)</div>
                      <div className="font-semibold truncate">{info.host}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(info.host, 'Host')}
                      className="btn-ghost p-1.5 cursor-pointer"
                    >
                      <Copy size={11} />
                    </button>
                  </div>

                  <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[10px] ink-muted">Port (Container DNS: {container.name})</div>
                      <div className="font-semibold truncate">{info.portsLabel}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(info.primaryPort, 'Port')}
                      className="btn-ghost p-1.5 cursor-pointer"
                    >
                      <Copy size={11} />
                    </button>
                  </div>

                  <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="text-[10px] ink-muted">Username</div>
                      <div className="font-semibold truncate">{info.usernameNote || info.username}</div>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyText(info.username, 'Username')}
                      className="btn-ghost p-1.5 cursor-pointer"
                    >
                      <Copy size={11} />
                    </button>
                  </div>

                  <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[10px] ink-muted">Password</div>
                      <div className="font-semibold truncate">
                        {showPass ? info.password || '(empty)' : '••••••••••••••••'}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => setShowPass((v) => !v)}
                        className="btn-ghost p-1.5 cursor-pointer"
                        title={showPass ? 'Hide' : 'Show'}
                      >
                        {showPass ? <EyeOff size={11} /> : <Eye size={11} />}
                      </button>
                      <button
                        type="button"
                        onClick={() => copyText(info.password, 'Password')}
                        className="btn-ghost p-1.5 cursor-pointer"
                        title="Copy password"
                      >
                        <Copy size={11} />
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* 2. SSH Tunnel Parameters */}
              {node && (
                <div className="rounded-xl border hairline p-3.5 space-y-2 surface">
                  <div className="font-semibold">SSH Tunnel Settings (Navicat / Redis Insight / DataGrip)</div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mono text-[11px]">
                    <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[10px] ink-muted">SSH Host : Port</div>
                        <div className="font-semibold truncate">
                          {node.host}:{node.port}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyText(node.host, 'SSH Host')}
                        className="btn-ghost p-1.5 cursor-pointer"
                      >
                        <Copy size={11} />
                      </button>
                    </div>

                    <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[10px] ink-muted">SSH Username</div>
                        <div className="font-semibold truncate">{node.user}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyText(node.user, 'SSH Username')}
                        className="btn-ghost p-1.5 cursor-pointer"
                      >
                        <Copy size={11} />
                      </button>
                    </div>

                    <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="text-[10px] ink-muted">Private Key File</div>
                        <div className="font-semibold truncate" title={sshKeyPath}>
                          {sshKeyPath}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => copyText(sshKeyPath, 'Key path')}
                        className="btn-ghost p-1.5 cursor-pointer"
                      >
                        <Copy size={11} />
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3.5">
              {/* Explicit Target Card (Section 八 #4) */}
              {node && (
                <div className="p-3 rounded-xl surface-alt border hairline flex flex-wrap items-center justify-between gap-2 mono text-[11px]">
                  <div>
                    <span className="font-bold">{node.id}</span>
                    <span className="ink-muted"> ({node.user}@{node.host}:{node.port})</span>
                    <span className="ink-muted"> · {runtime}/{container.name}</span>
                  </div>
                  <span className="ink-muted truncate max-w-64" title={info.mounts.join(', ')}>
                    Mounts: {info.mounts.join(', ') || 'none'}
                  </span>
                </div>
              )}

              {/* Active Accounts & Add User */}
              <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
                <div className="font-semibold flex items-center gap-1.5">
                  <UserPlus size={13} className="ink-muted" />
                  <span>Active Accounts ({info.users.length})</span>
                </div>

                {info.users.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {info.users.map((u, idx) => (
                      <span
                        key={`${u.name}-${idx}`}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md surface-alt border hairline mono text-[11px]"
                      >
                        <span className="font-semibold">{u.name}</span>
                        <span className="ink-muted">{u.role}</span>
                      </span>
                    ))}
                  </div>
                )}

                {info.kind !== 'minio' && container.up && (
                  <div className="space-y-2 pt-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        value={newUserName}
                        onChange={(e) => setNewUserName(e.target.value)}
                        placeholder="Username (e.g. app_user)"
                        className="w-40 px-3 py-1.5 rounded-lg mono surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                      />
                      <input
                        value={newUserPass}
                        onChange={(e) => setNewUserPass(e.target.value)}
                        placeholder="Password"
                        className="flex-1 min-w-36 px-3 py-1.5 rounded-lg mono surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                      />
                      <div className="inline-flex items-center gap-0.5 p-0.5 rounded-lg border hairline surface-alt">
                        <button
                          type="button"
                          onClick={() => setNewUserTier('app')}
                          className={`${newUserTier === 'app' ? 'btn-primary' : 'seg-off'} px-2 py-1 text-[11px] cursor-pointer`}
                          title="Least-privilege application user (no SUPERUSER / dangerous commands)"
                        >
                          App User
                        </button>
                        <button
                          type="button"
                          onClick={() => setNewUserTier('admin')}
                          className={`${newUserTier === 'admin' ? 'btn-primary' : 'seg-off'} px-2 py-1 text-[11px] cursor-pointer`}
                          title="Full administrative privileges"
                        >
                          Admin
                        </button>
                      </div>
                    </div>
                    {info.kind === 'mysql' && newUserTier === 'app' && (
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[11px] ink-muted">Database Scope (DML only):</span>
                        <input
                          value={mysqlTargetDb}
                          onChange={(e) => setMysqlTargetDb(e.target.value)}
                          placeholder="Database name (e.g. app_db)"
                          className="w-44 px-2.5 py-1 rounded-md mono text-[11px] surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                        />
                        {info.databases.map((db) => (
                          <button
                            key={db}
                            type="button"
                            onClick={() => setMysqlTargetDb(db)}
                            className={`px-2 py-0.5 rounded mono text-[10px] border hairline cursor-pointer ${mysqlTargetDb === db ? 'btn-primary' : 'surface-alt ink-muted'}`}
                          >
                            {db}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-[11px] ink-muted cursor-pointer">
                        <input
                          type="checkbox"
                          checked={allowUpdateExistingUser}
                          onChange={(e) => setAllowUpdateExistingUser(e.target.checked)}
                        />
                        <span>Allow updating password/role if username already exists</span>
                      </label>
                      <button
                        type="button"
                        disabled={creatingUser || !newUserName.trim()}
                        onClick={handleCreateServiceUser}
                        className="btn-ghost px-3 py-1.5 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                      >
                        <Plus size={12} />
                        <span>{creatingUser ? 'Saving…' : 'Create Account'}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Update Primary Password */}
              <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-semibold flex items-center gap-1.5">
                    <KeyRound size={12} className="ink-muted" />
                    <span>
                      Rotate Primary Password (<span className="mono">{info.username}</span>)
                    </span>
                  </span>
                  <span className="text-[11px] ink-muted">
                    {info.kind === 'minio' && !info.hasPersistentDataMount
                      ? 'Blocked without /data volume mount'
                      : restartsOnPasswordChange
                        ? 'Atomically restarts container & verifies readiness'
                        : 'Applied live in-place (zero container restart)'}
                  </span>
                </div>
                {rotationVerifyMsg && (
                  <div
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-medium flex items-center gap-1.5 ${
                      rotationEphemeral ? 'bg-accent-soft border border-[var(--accent)]' : 'bg-ok-soft'
                    }`}
                  >
                    {rotationEphemeral ? (
                      <AlertTriangle size={12} className="accent shrink-0" />
                    ) : (
                      <CheckCircle2 size={12} className="text-ok shrink-0" />
                    )}
                    <span>{rotationVerifyMsg}</span>
                  </div>
                )}
                {needsEphemeralConfirm && (
                  <label className="p-2.5 rounded-lg bg-accent-soft border border-[var(--accent)] flex items-start gap-2 text-[11px] font-semibold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmEphemeralRedis}
                      onChange={(e) => setConfirmEphemeralRedis(e.target.checked)}
                      className="mt-0.5"
                    />
                    <span>
                      Redis active storage directory has no persistent volume — apply temporary live password for this
                      running session only (container restart will revert to startup flag)
                    </span>
                  </label>
                )}
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex-1 min-w-48 flex items-center rounded-lg surface-alt border hairline focus-within:border-[var(--accent)] pr-1.5">
                    <input
                      type={showNewAdminPass ? 'text' : 'password'}
                      value={newAdminPass}
                      onChange={(e) => setNewAdminPass(e.target.value)}
                      placeholder="Enter new primary password…"
                      className="flex-1 px-3 py-1.5 bg-transparent mono focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => setShowNewAdminPass((v) => !v)}
                      className="btn-ghost p-1 cursor-pointer"
                    >
                      {showNewAdminPass ? <EyeOff size={11} /> : <Eye size={11} />}
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setNewAdminPass(generateStrongSecret(18));
                      setShowNewAdminPass(true);
                    }}
                    className="btn-ghost px-2.5 py-1.5 cursor-pointer"
                  >
                    Generate
                  </button>
                  <button
                    type="button"
                    disabled={updatingPass || !newAdminPass.trim()}
                    onClick={handleUpdatePrimaryPassword}
                    className="btn-accent px-3 py-1.5 cursor-pointer disabled:opacity-50"
                  >
                    {updatingPass ? 'Updating…' : 'Rotate Password'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : (
        /* Generic Container Environment, Ports & Mounts Inspector */
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mono text-[11px]">
            <div className="p-2.5 rounded-lg surface border hairline">
              <div className="text-[10px] ink-muted">Ports</div>
              <div className="font-semibold truncate mt-0.5">{info.portsLabel}</div>
            </div>
            <div className="p-2.5 rounded-lg surface border hairline">
              <div className="text-[10px] ink-muted">Networks</div>
              <div className="font-semibold truncate mt-0.5">{info.networks.join(', ') || 'default'}</div>
            </div>
            <div className="p-2.5 rounded-lg surface border hairline">
              <div className="text-[10px] ink-muted">Volumes</div>
              <div className="font-semibold truncate mt-0.5" title={info.mounts.join(', ')}>
                {info.mounts.join(', ') || 'none'}
              </div>
            </div>
          </div>

          <div className="rounded-xl border hairline overflow-hidden surface">
            <div className="px-3.5 py-2 surface-alt border-b hairline font-semibold">
              Environment Variables ({info.envList.length})
            </div>
            {info.envList.length === 0 ? (
              <div className="p-6 text-center ink-muted">No custom environment variables</div>
            ) : (
              <div className="divide-y divide-[var(--line)] max-h-72 overflow-y-auto mono text-[11px]">
                {info.envList.map((item) => {
                  const shown = !item.secret || revealedEnvKeys[item.k];
                  return (
                    <div key={item.k} className="px-3.5 py-2 flex items-center justify-between gap-3">
                      <span className="font-semibold shrink-0">{item.k}</span>
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="ink-soft truncate">{shown ? item.v : '••••••••••••'}</span>
                        {item.secret && (
                          <button
                            type="button"
                            onClick={() =>
                              setRevealedEnvKeys((prev) => ({ ...prev, [item.k]: !prev[item.k] }))
                            }
                            className="btn-ghost p-1 cursor-pointer"
                          >
                            {shown ? <EyeOff size={11} /> : <Eye size={11} />}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => copyText(item.v, item.k)}
                          className="btn-ghost p-1 cursor-pointer"
                        >
                          <Copy size={11} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
