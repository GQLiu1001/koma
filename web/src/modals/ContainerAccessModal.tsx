import { useEffect, useState } from 'react';
import { Copy, Eye, EyeOff, KeyRound, Plus, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import type { ContainerInfo, NodeItem } from '../types/koma';

export type ManagedServiceKind = 'mysql' | 'postgres' | 'redis' | 'rabbitmq' | 'minio';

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

function sanitizeIdentifier(s: string): string {
  return s.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 32);
}

function sanitizePassword(s: string): string {
  return s.replace(/['"`$\\;\n\r]/g, '').trim();
}

function isSensitiveEnvKey(k: string): boolean {
  return /(PASS|PWD|SECRET|TOKEN|KEY|AUTH)/i.test(k);
}

interface InspectJson {
  Name?: string;
  Config?: {
    Image?: string;
    Env?: string[];
    Cmd?: string[];
  };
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
  kind: ManagedServiceKind | null;
  image: string;
  host: string;
  portsLabel: string;
  primaryPort: string;
  username: string;
  usernameNote?: string;
  password: string;
  users: { name: string; role: string }[];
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
  const [loading, setLoading] = useState(false);
  const [info, setInfo] = useState<ParsedContainerState | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [revealedEnvKeys, setRevealedEnvKeys] = useState<Record<string, boolean>>({});
  const [newAdminPass, setNewAdminPass] = useState('');
  const [updatingPass, setUpdatingPass] = useState(false);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPass, setNewUserPass] = useState('');
  const [creatingUser, setCreatingUser] = useState(false);

  const copyText = (val: string, label: string) => {
    navigator.clipboard
      ?.writeText(val)
      .then(() => toast(`Copied ${label}`))
      .catch(() => toast('Clipboard permission denied'));
  };

  const loadContainerDetails = async () => {
    if (!node || !container) return;
    setLoading(true);
    try {
      const inspectRes = await api.exec(node.id, `${runtime} inspect '${container.name.replace(/'/g, '')}'`);
      if (inspectRes.exit_code !== 0) {
        toast(`Failed to inspect ${container.name}`);
        setLoading(false);
        return;
      }
      const arr = JSON.parse(inspectRes.stdout) as InspectJson[];
      const raw = arr[0] || {};
      const cfg = raw.Config || {};
      const envs = cfg.Env || [];
      const cmds = cfg.Cmd || [];
      const kind = detectManagedKind(container);

      const findEnv = (key: string) => {
        const hit = envs.find((e) => e.startsWith(`${key}=`));
        return hit ? hit.slice(key.length + 1) : '';
      };

      // Extract port bindings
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
        (Object.values(pb)
          .flat()
          .find((b) => b?.HostPort)?.HostPort) ||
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

      // Extract mounts & networks
      const mounts = (raw.HostConfig?.Binds || []).map((b) => {
        const parts = b.split(':');
        return parts.length >= 2 ? `${parts[0]}:${parts[1]}` : b;
      });
      const networks = Object.keys(raw.NetworkSettings?.Networks || {});

      // Filter user-meaningful env vars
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

      const users: { name: string; role: string }[] = [];
      const cName = container.name.replace(/'/g, '');
      const safePw = sanitizePassword(password);

      if (kind && container.up) {
        let usersCmd = '';
        if (kind === 'mysql' && safePw) {
          usersCmd = `${runtime} exec -e MYSQL_PWD='${safePw}' '${cName}' mysql -N -B -uroot -e "SELECT user, host FROM mysql.user WHERE user NOT LIKE 'mysql.%' ORDER BY user;" 2>/dev/null || true`;
        } else if (kind === 'postgres') {
          usersCmd = `${runtime} exec '${cName}' psql -U '${sanitizeIdentifier(username) || 'postgres'}' -t -A -F '|' -c "SELECT rolname, CASE WHEN rolsuper THEN 'superuser' ELSE 'login' END FROM pg_roles WHERE rolcanlogin ORDER BY rolname;" 2>/dev/null || true`;
        } else if (kind === 'redis' && safePw) {
          usersCmd = `${runtime} exec -e REDISCLI_AUTH='${safePw}' '${cName}' redis-cli --raw ACL USERS 2>/dev/null || true`;
        } else if (kind === 'rabbitmq') {
          usersCmd = `${runtime} exec '${cName}' rabbitmqctl list_users --no-table-headers --quiet 2>/dev/null || true`;
        }

        if (usersCmd) {
          const uRes = await api.exec(node.id, usersCmd);
          for (const rawLine of uRes.stdout.split('\n')) {
            const line = rawLine.trim();
            if (!line) continue;
            if (kind === 'mysql') {
              const [u, h] = line.split(/\s+/);
              if (u) users.push({ name: u, role: `@${h || '%'}` });
            } else if (kind === 'postgres') {
              const [u, role] = line.split('|');
              if (u) users.push({ name: u, role: role || 'login' });
            } else if (kind === 'redis') {
              users.push({ name: line, role: line === 'default' ? 'default ACL' : 'ACL user' });
            } else if (kind === 'rabbitmq') {
              const [u, tags] = line.split(/\t+/);
              if (u && !(u === 'user' && tags === 'tags')) {
                users.push({ name: u, role: tags || 'user' });
              }
            }
          }
        } else if (kind === 'minio') {
          users.push({ name: username, role: 'root admin' });
        }
      }

      setInfo({
        kind,
        image: cfg.Image || container.image,
        host: '127.0.0.1',
        portsLabel: hostPorts.join(', ') || primaryPort || '—',
        primaryPort,
        username,
        usernameNote,
        password,
        users,
        envList,
        mounts,
        networks,
        rawInspect: raw,
      });
      setNewAdminPass(password);
    } catch (e) {
      toast(`Inspect failed: ${String(e)}`);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (open && node && container) {
      setInfo(null);
      setShowPass(false);
      setRevealedEnvKeys({});
      setNewUserName('');
      setNewUserPass(generateStrongSecret(16));
      loadContainerDetails();
    }
  }, [open, node?.id, container?.name, runtime]);

  const buildRecreateCmd = (raw: InspectJson, cName: string, overrideEnv: Record<string, string>, nextRedisPass?: string) => {
    const cfg = raw.Config || {};
    const hc = raw.HostConfig || {};
    const image = (cfg.Image || container?.image || '').replace(/'/g, '');
    const restartName = hc.RestartPolicy?.Name || 'always';
    const nets = Object.keys(raw.NetworkSettings?.Networks || {}).filter((n) => n && n !== 'bridge' && n !== 'podman');
    const netFlag = nets.length > 0 ? `--network '${nets[0].replace(/'/g, '')}'` : '';

    const volFlags = (hc.Binds || [])
      .map((b) => {
        const parts = b.split(':');
        if (parts.length >= 2) {
          return `-v '${parts[0].replace(/'/g, '')}:${parts[1].replace(/'/g, '')}'`;
        }
        return '';
      })
      .filter(Boolean)
      .join(' ');

    const portFlags: string[] = [];
    for (const [cPort, bindings] of Object.entries(hc.PortBindings || {})) {
      const cleanCPort = cPort.replace('/tcp', '');
      for (const b of bindings || []) {
        if (b?.HostPort) {
          const hip = b.HostIp ? `${b.HostIp}:` : '127.0.0.1:';
          portFlags.push(`-p '${hip}${b.HostPort}:${cleanCPort}'`);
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
      .map(([k, v]) => `-e '${k}=${v.replace(/'/g, '')}'`)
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
    // Strip container entrypoint binary name if Podman stored default Cmd like ["mysqld"]
    if (
      cmdArgs.length === 1 &&
      ['mysqld', 'postgres', 'rabbitmq-server', 'redis-server'].includes(cmdArgs[0])
    ) {
      cmdArgs = [];
    }
    const tailArgs = cmdArgs.map((a) => `'${a.replace(/'/g, '')}'`).join(' ');

    return `${runtime} rm -f '${cName}' && ${runtime} run -d --restart=${restartName} ${netFlag} --name '${cName}' ${volFlags} ${portFlags.join(' ')} ${envFlags} '${image}' ${tailArgs}`.trim();
  };

  const handleUpdatePrimaryPassword = async () => {
    if (!node || !container || !info || !info.kind || updatingPass) return;
    const nextPw = sanitizePassword(newAdminPass);
    if (nextPw.length < 6) {
      toast('Password must be at least 6 characters');
      return;
    }
    const oldPw = sanitizePassword(info.password);
    const cName = container.name.replace(/'/g, '');
    setUpdatingPass(true);

    let cmd = '';
    if (info.kind === 'mysql') {
      const recreate = buildRecreateCmd(info.rawInspect, cName, { MYSQL_ROOT_PASSWORD: nextPw });
      cmd = `${runtime} exec -e MYSQL_PWD='${oldPw}' '${cName}' mysql -uroot -e "ALTER USER 'root'@'%' IDENTIFIED BY '${nextPw}'; ALTER USER 'root'@'localhost' IDENTIFIED BY '${nextPw}'; FLUSH PRIVILEGES;" && ${recreate}`;
    } else if (info.kind === 'postgres') {
      const u = sanitizeIdentifier(info.username) || 'postgres';
      const recreate = buildRecreateCmd(info.rawInspect, cName, { POSTGRES_PASSWORD: nextPw });
      cmd = `${runtime} exec '${cName}' psql -U '${u}' -c "ALTER USER ${u} WITH PASSWORD '${nextPw}';" && ${recreate}`;
    } else if (info.kind === 'redis') {
      const recreate = buildRecreateCmd(info.rawInspect, cName, {}, nextPw);
      cmd = `(${runtime} exec -e REDISCLI_AUTH='${oldPw}' '${cName}' redis-cli save >/dev/null 2>&1 || true) && ${recreate}`;
    } else if (info.kind === 'rabbitmq') {
      const recreate = buildRecreateCmd(info.rawInspect, cName, { RABBITMQ_DEFAULT_PASS: nextPw });
      cmd = `${runtime} exec '${cName}' rabbitmqctl change_password '${info.username}' '${nextPw}' && ${recreate}`;
    } else if (info.kind === 'minio') {
      cmd = buildRecreateCmd(info.rawInspect, cName, { MINIO_ROOT_PASSWORD: nextPw });
    }

    try {
      const res = await api.exec(node.id, cmd);
      if (res.exit_code === 0) {
        toast(`Updated ${container.name} password (data preserved)`);
        onChanged?.();
        await loadContainerDetails();
      } else {
        toast(`Password update failed: ${(res.stderr || res.stdout).trim().slice(0, 80)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
    } finally {
      setUpdatingPass(false);
    }
  };

  const handleCreateServiceUser = async () => {
    if (!node || !container || !info || !info.kind || creatingUser) return;
    const uName = sanitizeIdentifier(newUserName);
    const uPass = sanitizePassword(newUserPass);
    if (!uName || uPass.length < 6) {
      toast('Enter a valid username and 6+ char password');
      return;
    }
    const adminPw = sanitizePassword(info.password);
    const cName = container.name.replace(/'/g, '');
    setCreatingUser(true);

    let cmd = '';
    if (info.kind === 'mysql') {
      cmd = `${runtime} exec -e MYSQL_PWD='${adminPw}' '${cName}' mysql -uroot -e "CREATE USER IF NOT EXISTS '${uName}'@'%' IDENTIFIED BY '${uPass}'; ALTER USER '${uName}'@'%' IDENTIFIED BY '${uPass}'; GRANT ALL PRIVILEGES ON *.* TO '${uName}'@'%'; FLUSH PRIVILEGES;"`;
    } else if (info.kind === 'postgres') {
      const adminUser = sanitizeIdentifier(info.username) || 'postgres';
      cmd = `${runtime} exec '${cName}' psql -U '${adminUser}' -c "DO \\$\\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${uName}') THEN CREATE ROLE ${uName} LOGIN SUPERUSER PASSWORD '${uPass}'; ELSE ALTER ROLE ${uName} WITH LOGIN PASSWORD '${uPass}'; END IF; END \\$\\$;"`;
    } else if (info.kind === 'redis') {
      cmd = `${runtime} exec -e REDISCLI_AUTH='${adminPw}' '${cName}' redis-cli ACL SETUSER '${uName}' on '>${uPass}' '~*' '&*' '+@all'`;
    } else if (info.kind === 'rabbitmq') {
      cmd = `(${runtime} exec '${cName}' rabbitmqctl add_user '${uName}' '${uPass}' || ${runtime} exec '${cName}' rabbitmqctl change_password '${uName}' '${uPass}') && ${runtime} exec '${cName}' rabbitmqctl set_user_tags '${uName}' administrator && ${runtime} exec '${cName}' rabbitmqctl set_permissions -p / '${uName}' '.*' '.*' '.*'`;
    }

    try {
      const res = await api.exec(node.id, cmd);
      if (res.exit_code === 0) {
        toast(`Saved account '${uName}' on ${container.name}`);
        setNewUserName('');
        await loadContainerDetails();
      } else {
        toast(`User update failed: ${(res.stderr || res.stdout).trim().slice(0, 80)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
    } finally {
      setCreatingUser(false);
    }
  };

  const sshKeyPath = node?.key_path || '~/.ssh/id_ed25519';
  const titleText = container
    ? info?.kind
      ? `${container.name} · Access & Accounts`
      : `${container.name} · Environment & Mounts`
    : 'Container Access';

  return (
    <Modal open={open} title={titleText} onClose={onClose}>
      {loading || !info || !container ? (
        <TermSkeleton lines={6} />
      ) : info.kind ? (
        <div className="space-y-4 text-xs">
          {/* 1. Live Service Credentials */}
          <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
            <div className="flex items-center justify-between">
              <span className="font-semibold flex items-center gap-1.5">
                <ShieldCheck size={13} className="text-ok" />
                <span>Service Credentials</span>
              </span>
              <button
                type="button"
                onClick={loadContainerDetails}
                className="btn-ghost px-2 py-0.5 text-[11px] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw size={10} />
                <span>Refresh</span>
              </button>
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

          {/* 3. Update Primary Password */}
          <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
            <div className="font-semibold flex items-center gap-1.5">
              <KeyRound size={12} className="ink-muted" />
              <span>
                Change Primary Password (<span className="mono">{info.username}</span>) · Data Preserved
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={newAdminPass}
                onChange={(e) => setNewAdminPass(e.target.value)}
                placeholder="New password"
                className="flex-1 min-w-44 px-3 py-1.5 rounded-lg mono surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                onClick={() => setNewAdminPass(generateStrongSecret(18))}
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
                {updatingPass ? 'Updating…' : 'Save Password'}
              </button>
            </div>
          </div>

          {/* 4. Active Accounts & Add User */}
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
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <input
                  value={newUserName}
                  onChange={(e) => setNewUserName(e.target.value)}
                  placeholder="New username (e.g. app_user)"
                  className="w-44 px-3 py-1.5 rounded-lg mono surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <input
                  value={newUserPass}
                  onChange={(e) => setNewUserPass(e.target.value)}
                  placeholder="Password"
                  className="flex-1 min-w-40 px-3 py-1.5 rounded-lg mono surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  disabled={creatingUser || !newUserName.trim()}
                  onClick={handleCreateServiceUser}
                  className="btn-ghost px-3 py-1.5 inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                >
                  <Plus size={12} />
                  <span>{creatingUser ? 'Saving…' : 'Add / Update User'}</span>
                </button>
              </div>
            )}
          </div>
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
