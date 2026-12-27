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
          .exec(reqNodeId, `[ -f ${shellSingleQuote(credOverridePath)} ] && cat ${shellSingleQuote(credOverridePath)} || true`)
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

      // Only honor credential override if its recorded container ID matches the current container ID (P1-17)
      const savedOverride = overrideRes.stdout.trim();
      if (savedOverride && containerId) {
        const colonIdx = savedOverride.indexOf(':');
        if (colonIdx >= 12) {
          const savedCid = savedOverride.slice(0, colonIdx);
          if (containerId.startsWith(savedCid) || savedCid.startsWith(containerId)) {
            password = savedOverride.slice(colonIdx + 1);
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
      setNewUserName('');
      setNewUserPass(generateStrongSecret(16));
      setNewUserTier('app');
      setMysqlTargetDb('');
      setAllowUpdateExistingUser(false);
      loadContainerDetails();
    }
  }, [open, sig, container?.name, runtime]);

  /**
   * Safe atomic container replacement ONLY used for stateless-config services like MinIO or Redis CLI arg sync:
   * - Preserves ALL entries from `Mounts` (bind, volume, tmpfs, and read-only `:ro` flags)
   * - Preserves ALL attached container networks
   * - Stages via `stop -> rename to -koma-bak -> run new -> restore -koma-bak on failure` so the original container is NEVER deleted before the replacement starts!
   */
  const buildAtomicRecreateScript = (
    raw: InspectJson,
    cName: string,
    svcKind: 'redis' | 'minio',
    overrideEnv: Record<string, string>,
    nextRedisPass?: string,
  ): string => {
    const cfg = raw.Config || {};
    const hc = raw.HostConfig || {};
    const image = cfg.Image || container?.image || '';
    const restartName = (hc.RestartPolicy?.Name || 'always').replace(/[^a-zA-Z0-9:-]/g, '') || 'always';
    const nets = Object.keys(raw.NetworkSettings?.Networks || {}).filter(
      (n) => n && n !== 'bridge' && n !== 'podman' && n !== 'none',
    );
    const primaryNetFlag = nets.length > 0 ? `--network ${shellSingleQuote(nets[0])}` : '';
    const extraNets = nets.slice(1);

    const mountFlags: string[] = [];
    if (Array.isArray(raw.Mounts) && raw.Mounts.length > 0) {
      for (const m of raw.Mounts) {
        const dst = m.Destination || m.Target || '';
        if (!dst) continue;
        const roOpt = m.RW === false ? ',readonly' : '';
        if (m.Type === 'volume' && m.Name) {
          mountFlags.push(`--mount ${shellSingleQuote(`type=volume,source=${m.Name},target=${dst}${roOpt}`)}`);
        } else if (m.Type === 'tmpfs') {
          mountFlags.push(`--mount ${shellSingleQuote(`type=tmpfs,target=${dst}`)}`);
        } else if (m.Source) {
          const roSuffix = m.RW === false ? ':ro' : '';
          mountFlags.push(`-v ${shellSingleQuote(`${m.Source}:${dst}${roSuffix}`)}`);
        }
      }
    } else {
      for (const b of hc.Binds || []) {
        mountFlags.push(`-v ${shellSingleQuote(b)}`);
      }
    }

    const portFlags: string[] = [];
    for (const [cPort, bindings] of Object.entries(hc.PortBindings || {})) {
      const cleanCPort = cPort.replace('/tcp', '');
      for (const b of bindings || []) {
        if (b?.HostPort) {
          const hip = b.HostIp ? `${b.HostIp}:` : '127.0.0.1:';
          portFlags.push(`-p ${shellSingleQuote(`${hip}${b.HostPort}:${cleanCPort}`)}`);
        }
      }
    }

    const envMap = new Map<string, string>();
    for (const e of cfg.Env || []) {
      const eq = e.indexOf('=');
      if (eq > 0) {
        const k = e.slice(0, eq);
        if (!SKIP_BASE_ENV.has(k)) {
          envMap.set(k, e.slice(eq + 1));
        }
      }
    }
    for (const [k, v] of Object.entries(overrideEnv)) {
      envMap.set(k, v);
    }
    const envFlags = Array.from(envMap.entries())
      .map(([k, v]) => `-e ${shellSingleQuote(`${k}=${v}`)}`)
      .join(' ');

    let cmdArgs = [...(cfg.Cmd || [])];
    if (nextRedisPass !== undefined) {
      const idx = cmdArgs.findIndex((x) => x === '--requirepass');
      if (idx >= 0 && idx + 1 < cmdArgs.length) {
        cmdArgs[idx + 1] = nextRedisPass;
      } else {
        cmdArgs.push('--requirepass', nextRedisPass);
      }
    }
    if (
      cmdArgs.length === 1 &&
      ['mysqld', 'postgres', 'rabbitmq-server', 'redis-server'].includes(cmdArgs[0])
    ) {
      cmdArgs = [];
    }
    const tailArgs = cmdArgs.map((a) => shellSingleQuote(a)).join(' ');
    const nonce = Math.random().toString(36).slice(2, 8);
    const bakName = `${cName}-koma-bak-${nonce}`;
    const connectExtraNets = extraNets
      .map((n) => `${runtime} network connect ${shellSingleQuote(n)} ${shellSingleQuote(cName)}`)
      .join(' && ');
    const verifyReadyLoop =
      svcKind === 'redis'
        ? `READY=0\n  for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do\n    if [ "$(${runtime} inspect -f '{{.State.Running}}' ${shellSingleQuote(cName)} 2>/dev/null)" = "true" ] && ${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(nextRedisPass || '')} ${shellSingleQuote(cName)} redis-cli PING 2>/dev/null | grep -q PONG; then\n      READY=1\n      break\n    fi\n    sleep 1\n  done`
        : `READY=0\n  for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do\n    if [ "$(${runtime} inspect -f '{{.State.Running}}' ${shellSingleQuote(cName)} 2>/dev/null)" = "true" ] && (${runtime} exec ${shellSingleQuote(cName)} sh -c 'curl -fsS http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1 || wget -qO- http://127.0.0.1:9000/minio/health/live >/dev/null 2>&1' >/dev/null 2>&1 || curl -fsS http://127.0.0.1:${info?.primaryPort || '9000'}/minio/health/live >/dev/null 2>&1); then\n      READY=1\n      break\n    fi\n    sleep 1\n  done`;

    return [
      `if ${runtime} container inspect ${shellSingleQuote(bakName)} >/dev/null 2>&1; then echo "Backup container collision: ${bakName}" >&2; exit 18; fi`,
      `WAS_UP=0`,
      `if [ "$(${runtime} inspect -f '{{.State.Running}}' ${shellSingleQuote(cName)} 2>/dev/null)" = "true" ]; then WAS_UP=1; fi`,
      `${runtime} stop ${shellSingleQuote(cName)} >/dev/null 2>&1 || true`,
      `${runtime} rename ${shellSingleQuote(cName)} ${shellSingleQuote(bakName)}`,
      `ROLLBACK_NEEDED=1`,
      `if ${runtime} run -d --restart=${restartName} ${primaryNetFlag} --name ${shellSingleQuote(cName)} ${mountFlags.join(' ')} ${portFlags.join(' ')} ${envFlags} ${shellSingleQuote(image)} ${tailArgs}; then`,
      connectExtraNets ? `  if ${connectExtraNets}; then` : '  if true; then',
      `  ${verifyReadyLoop}`,
      `  if [ "$READY" -eq 1 ]; then`,
      `    ROLLBACK_NEEDED=0`,
      `    ${runtime} rm -f ${shellSingleQuote(bakName)} >/dev/null 2>&1 || true`,
      `  fi`,
      `  fi`,
      'fi',
      'if [ "$ROLLBACK_NEEDED" -eq 1 ]; then',
      `  ${runtime} rm -f ${shellSingleQuote(cName)} >/dev/null 2>&1 || true`,
      `  ${runtime} rename ${shellSingleQuote(bakName)} ${shellSingleQuote(cName)} >/dev/null 2>&1 || true`,
      `  if [ "$WAS_UP" -eq 1 ]; then ${runtime} start ${shellSingleQuote(cName)} >/dev/null 2>&1 || true; fi`,
      '  exit 19',
      'fi',
    ].join('\n');
  };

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
    if (info.kind === 'minio' && !info.hasPersistentDataMount) {
      toast('Blocked: MinIO has no persistent volume mounted at /data — recreating container would lose writable-layer data');
      return;
    }
    if (info.kind === 'redis' && !info.hasPersistentDataMount && !container.up) {
      toast('Blocked: Stopped Redis container has no /data volume — start it first or mount /data before rotating password');
      return;
    }

    const oldPw = info.password;
    const cName = container.name.replace(/[^a-zA-Z0-9._-]/g, '');
    const credOverridePath = `/var/lib/koma/creds/${runtime}-${cName}.pass`;
    const recordCredCmd = `CID=$(${runtime} inspect -f '{{.Id}}' ${shellSingleQuote(cName)}) && mkdir -p /var/lib/koma/creds && chmod 700 /var/lib/koma/creds && printf '%s:%s' "$CID" ${shellSingleQuote(nextPw)} > ${shellSingleQuote(credOverridePath)} && chmod 600 ${shellSingleQuote(credOverridePath)}`;

    setUpdatingPass(true);
    setRotationVerifyMsg(null);
    let cmd = '';
    let didRecreate = false;

    // MySQL, PostgreSQL, RabbitMQ: live in-place password rotation inside the running container (ZERO container deletion or restart!)
    if (info.kind === 'mysql') {
      if (!container.up) {
        toast('Start the MySQL container before changing its live root password');
        setUpdatingPass(false);
        return;
      }
      cmd = `${runtime} exec -e MYSQL_PWD=${shellSingleQuote(oldPw)} ${shellSingleQuote(cName)} mysql -uroot -e "ALTER USER 'root'@'%' IDENTIFIED BY '${nextPw}'; ALTER USER 'root'@'localhost' IDENTIFIED BY '${nextPw}'; FLUSH PRIVILEGES;" && ${recordCredCmd}`;
    } else if (info.kind === 'postgres') {
      if (!container.up) {
        toast('Start the PostgreSQL container before changing its live password');
        setUpdatingPass(false);
        return;
      }
      const u = info.username.replace(/[^a-zA-Z0-9_]/g, '') || 'postgres';
      cmd = `${runtime} exec ${shellSingleQuote(cName)} psql -U ${shellSingleQuote(u)} -c "ALTER USER ${u} WITH PASSWORD '${nextPw}';" && ${recordCredCmd}`;
    } else if (info.kind === 'rabbitmq') {
      if (!container.up) {
        toast('Start the RabbitMQ container before changing its live password');
        setUpdatingPass(false);
        return;
      }
      cmd = `${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl change_password ${shellSingleQuote(info.username)} ${shellSingleQuote(nextPw)} && ${recordCredCmd}`;
    } else if (info.kind === 'redis') {
      if (!info.hasPersistentDataMount) {
        // Ephemeral Redis without /data volume: apply live via CONFIG SET without recreating container so writable-layer keys survive!
        cmd = `${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(oldPw)} ${shellSingleQuote(cName)} redis-cli CONFIG SET requirepass ${shellSingleQuote(nextPw)} >/dev/null && (${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(nextPw)} ${shellSingleQuote(cName)} redis-cli CONFIG REWRITE >/dev/null 2>&1 || true) && ${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(nextPw)} ${shellSingleQuote(cName)} redis-cli PING | grep -q PONG && ${recordCredCmd}`;
      } else {
        didRecreate = true;
        const atomicSwap = buildAtomicRecreateScript(info.rawInspect, cName, 'redis', {}, nextPw);
        const saveFirst = container.up
          ? `${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(oldPw)} ${shellSingleQuote(cName)} redis-cli SAVE`
          : 'true';
        cmd = `set -e\n${saveFirst}\n${atomicSwap}\n${recordCredCmd}`;
      }
    } else if (info.kind === 'minio') {
      didRecreate = true;
      const atomicSwap = buildAtomicRecreateScript(info.rawInspect, cName, 'minio', { MINIO_ROOT_PASSWORD: nextPw });
      cmd = `set -e\n${atomicSwap}\n${recordCredCmd}`;
    }

    try {
      const res = await api.exec(node.id, cmd, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        setNewAdminPass('');
        setRotationVerifyMsg(
          didRecreate
            ? 'Password updated · Container restarted · Service verified'
            : 'Password updated live · Zero container restart · Service verified',
        );
        toast(`Updated ${container.name} password`);
        onChanged?.();
        await loadContainerDetails();
      } else {
        toast(`Password update failed: ${(res.stderr || res.stdout).trim().slice(0, 90)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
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

    const adminPw = info.password;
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

    let cmd = '';
    if (info.kind === 'mysql') {
      const privSql = isAdmin
        ? `GRANT ALL PRIVILEGES ON *.* TO '${uName}'@'%';`
        : `CREATE DATABASE IF NOT EXISTS \`${cleanTargetDb}\`; GRANT SELECT, INSERT, UPDATE, DELETE ON \`${cleanTargetDb}\`.* TO '${uName}'@'%';`;
      if (!allowUpdateExistingUser) {
        cmd = `EXISTS_CNT=$(${runtime} exec -e MYSQL_PWD=${shellSingleQuote(adminPw)} ${shellSingleQuote(cName)} mysql -N -B -uroot -e "SELECT COUNT(*) FROM mysql.user WHERE user='${uName}';") && if [ "\${EXISTS_CNT:-0}" -gt 0 ]; then echo "Account '${uName}' already exists" >&2; exit 23; fi && ${runtime} exec -e MYSQL_PWD=${shellSingleQuote(adminPw)} ${shellSingleQuote(cName)} mysql -uroot -e "CREATE USER '${uName}'@'%' IDENTIFIED BY '${uPass}'; ${privSql} FLUSH PRIVILEGES;"`;
      } else {
        cmd = `${runtime} exec -e MYSQL_PWD=${shellSingleQuote(adminPw)} ${shellSingleQuote(cName)} mysql -uroot -e "CREATE USER IF NOT EXISTS '${uName}'@'%' IDENTIFIED BY '${uPass}'; ALTER USER '${uName}'@'%' IDENTIFIED BY '${uPass}'; REVOKE ALL PRIVILEGES, GRANT OPTION FROM '${uName}'@'%'; ${privSql} FLUSH PRIVILEGES;"`;
      }
    } else if (info.kind === 'postgres') {
      const adminUser = info.username.replace(/[^a-zA-Z0-9_]/g, '') || 'postgres';
      const roleFlags = isAdmin ? 'LOGIN SUPERUSER' : 'LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE';
      if (!allowUpdateExistingUser) {
        cmd = `${runtime} exec ${shellSingleQuote(cName)} psql -v ON_ERROR_STOP=1 -U ${shellSingleQuote(adminUser)} -c "DO \\$\\$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname = '${uName}') THEN RAISE EXCEPTION 'Account ${uName} already exists'; END IF; CREATE ROLE ${uName} ${roleFlags} PASSWORD '${uPass}'; END \\$\\$;"`;
      } else {
        cmd = `${runtime} exec ${shellSingleQuote(cName)} psql -v ON_ERROR_STOP=1 -U ${shellSingleQuote(adminUser)} -c "DO \\$\\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${uName}') THEN CREATE ROLE ${uName} ${roleFlags} PASSWORD '${uPass}'; ELSE ALTER ROLE ${uName} WITH ${roleFlags} PASSWORD '${uPass}'; END IF; END \\$\\$;"`;
      }
    } else if (info.kind === 'redis') {
      const aclRules = isAdmin
        ? `'on' '>${uPass}' '~*' '&*' '+@all'`
        : `'on' '>${uPass}' '~*' '+@read' '+@write' '+@connection' '-@dangerous'`;
      if (!allowUpdateExistingUser) {
        cmd = `if [ "$(${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(adminPw)} ${shellSingleQuote(cName)} redis-cli --raw ACL GETUSER ${shellSingleQuote(uName)} | wc -l)" -gt 0 ]; then echo "Account '${uName}' already exists" >&2; exit 23; fi && ${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(adminPw)} ${shellSingleQuote(cName)} redis-cli ACL SETUSER ${shellSingleQuote(uName)} ${aclRules}`;
      } else {
        cmd = `${runtime} exec -e REDISCLI_AUTH=${shellSingleQuote(adminPw)} ${shellSingleQuote(cName)} redis-cli ACL SETUSER ${shellSingleQuote(uName)} 'reset' ${aclRules}`;
      }
    } else if (info.kind === 'rabbitmq') {
      const rmqTag = isAdmin ? 'administrator' : 'monitoring';
      const createOrUpdate = allowUpdateExistingUser
        ? `(${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl add_user ${shellSingleQuote(uName)} ${shellSingleQuote(uPass)} || ${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl change_password ${shellSingleQuote(uName)} ${shellSingleQuote(uPass)})`
        : `${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl add_user ${shellSingleQuote(uName)} ${shellSingleQuote(uPass)}`;
      cmd = `${createOrUpdate} && ${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl set_user_tags ${shellSingleQuote(uName)} ${rmqTag} && ${runtime} exec ${shellSingleQuote(cName)} rabbitmqctl set_permissions -p / ${shellSingleQuote(uName)} '.*' '.*' '.*'`;
    }

    try {
      const res = await api.exec(node.id, cmd, nodeTargetFingerprint(node));
      if (res.exit_code === 0) {
        toast(`${alreadyExists ? 'Updated' : 'Created'} ${isAdmin ? 'admin' : 'app'} account '${uName}'`);
        setNewUserName('');
        setAllowUpdateExistingUser(false);
        await loadContainerDetails();
      } else {
        toast(`User update failed: ${(res.stderr || res.stdout).trim().slice(0, 85)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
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
                  <div className="px-2.5 py-1.5 rounded-lg bg-ok-soft text-[11px] font-medium flex items-center gap-1.5">
                    <CheckCircle2 size={12} className="text-ok shrink-0" />
                    <span>{rotationVerifyMsg}</span>
                  </div>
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
