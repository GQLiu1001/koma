import { useEffect, useRef, useState } from 'react';
import { Copy, Eye, EyeOff, KeyRound, Plus, RefreshCw, ShieldCheck, UserPlus } from 'lucide-react';
import { api } from '../api/client';
import { clearTask, startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import { nodeSignature, type NodeItem } from '../types/koma';

type ManagedServiceKind = 'mysql' | 'postgres' | 'redis' | 'rabbitmq' | 'minio';

interface Recipe {
  id: string;
  name: string;
  tag: string;
  needsContainerRuntime?: boolean;
  needsSecretLabel?: string;
  defaultUser?: string;
  defaultPort?: string;
  containerName?: string;
  managedKind?: ManagedServiceKind;
  checkCmd: (rt: string) => string;
  buildCmd: (rt: string, secret: string, isReinstall: boolean) => string;
}

interface LiveAccessInfo {
  containerName: string;
  host: string;
  internalHost: string;
  port: string;
  username: string;
  usernameNote?: string;
  password: string;
  users: { name: string; role: string }[];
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

const PODMAN_MIRROR_SETUP = `mkdir -p /etc/containers/registries.conf.d && [ -f /etc/containers/registries.conf.d/koma-mirrors.conf ] || cat > /etc/containers/registries.conf.d/koma-mirrors.conf << 'EOF'
unqualified-search-registries = ["docker.io"]

[[registry]]
prefix = "docker.io"
location = "docker.io"
[[registry.mirror]]
location = "docker.m.daocloud.io"
[[registry.mirror]]
location = "docker.1ms.run"
EOF`;

function wrapContainerCmd(rt: string, inner: string): string {
  const mirrorPrep = rt === 'podman' ? `${PODMAN_MIRROR_SETUP}\n` : '';
  return `${mirrorPrep}(${rt} network inspect koma-net >/dev/null 2>&1 || ${rt} network create koma-net >/dev/null 2>&1 || true) && ${inner}`;
}

const RECIPES: Recipe[] = [
  {
    id: 'podman',
    name: 'Podman',
    tag: 'Runtime',
    checkCmd: () => 'command -v podman',
    buildCmd: () =>
      `DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y podman podman-compose uidmap slirp4netns && (systemctl enable --now podman-restart.service >/dev/null 2>&1 || true) && ${PODMAN_MIRROR_SETUP}`,
  },
  {
    id: 'docker',
    name: 'Docker Engine',
    tag: 'Runtime',
    checkCmd: () => 'command -v docker',
    buildCmd: () => 'curl -fsSL https://get.docker.com | sh && systemctl enable --now docker',
  },
  {
    id: 'caddy',
    name: 'Caddy',
    tag: 'Proxy',
    checkCmd: () => 'command -v caddy',
    buildCmd: () =>
      'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y caddy && systemctl enable --now caddy',
  },
  {
    id: 'nginx',
    name: 'Nginx',
    tag: 'Proxy',
    checkCmd: () => 'command -v nginx',
    buildCmd: () =>
      'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx && systemctl enable --now nginx',
  },
  {
    id: 'mysql8',
    name: 'MySQL 8.0',
    tag: 'Database',
    needsContainerRuntime: true,
    needsSecretLabel: 'Root Password (user: root)',
    defaultUser: 'root',
    defaultPort: '3306',
    containerName: 'mysql8',
    managedKind: 'mysql',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx mysql8`,
    buildCmd: (rt, pw, reinst) =>
      wrapContainerCmd(
        rt,
        `mkdir -p /srv/data/mysql8 && ${reinst ? `${rt} rm -f mysql8 2>/dev/null || true && ` : ''}${rt} run -d --restart=always --network koma-net --name mysql8 -v /srv/data/mysql8:/var/lib/mysql -p 127.0.0.1:3306:3306 -e 'MYSQL_ROOT_PASSWORD=${sanitizePassword(pw)}' mysql:8.0`,
      ),
  },
  {
    id: 'postgres17',
    name: 'PostgreSQL 17',
    tag: 'Database',
    needsContainerRuntime: true,
    needsSecretLabel: 'Superuser Password (user: postgres)',
    defaultUser: 'postgres',
    defaultPort: '5432',
    containerName: 'pg17',
    managedKind: 'postgres',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx pg17`,
    buildCmd: (rt, pw, reinst) =>
      wrapContainerCmd(
        rt,
        `mkdir -p /srv/data/pg17 && ${reinst ? `${rt} rm -f pg17 2>/dev/null || true && ` : ''}${rt} run -d --restart=always --network koma-net --name pg17 -v /srv/data/pg17:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 -e 'POSTGRES_PASSWORD=${sanitizePassword(pw)}' pgvector/pgvector:pg17`,
      ),
  },
  {
    id: 'redis7',
    name: 'Redis 7',
    tag: 'Cache',
    needsContainerRuntime: true,
    needsSecretLabel: 'Redis Password (user: default)',
    defaultUser: 'default',
    defaultPort: '6379',
    containerName: 'redis7',
    managedKind: 'redis',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx redis7`,
    buildCmd: (rt, pw, reinst) =>
      wrapContainerCmd(
        rt,
        `mkdir -p /srv/data/redis7 && ${reinst ? `${rt} rm -f redis7 2>/dev/null || true && ` : ''}${rt} run -d --restart=always --network koma-net --name redis7 -v /srv/data/redis7:/data -p 127.0.0.1:6379:6379 redis:7.4-alpine --appendonly yes --requirepass '${sanitizePassword(pw)}'`,
      ),
  },
  {
    id: 'rabbitmq',
    name: 'RabbitMQ 4.0',
    tag: 'Queue',
    needsContainerRuntime: true,
    needsSecretLabel: 'Admin Password (user: admin)',
    defaultUser: 'admin',
    defaultPort: '5672 (UI 15672)',
    containerName: 'rabbitmq',
    managedKind: 'rabbitmq',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx rabbitmq`,
    buildCmd: (rt, pw, reinst) =>
      wrapContainerCmd(
        rt,
        `mkdir -p /srv/data/rabbitmq && ${reinst ? `${rt} rm -f rabbitmq 2>/dev/null || true && ` : ''}${rt} run -d --restart=always --network koma-net --name rabbitmq -v /srv/data/rabbitmq:/var/lib/rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 -e RABBITMQ_DEFAULT_USER=admin -e 'RABBITMQ_DEFAULT_PASS=${sanitizePassword(pw)}' rabbitmq:4.0-management-alpine`,
      ),
  },
  {
    id: 'minio',
    name: 'MinIO',
    tag: 'Storage',
    needsContainerRuntime: true,
    needsSecretLabel: 'Root Password (user: admin)',
    defaultUser: 'admin',
    defaultPort: '9000 (UI 9001)',
    containerName: 'minio',
    managedKind: 'minio',
    checkCmd: (rt) => `${rt} ps -a --format "{{.Names}}" 2>/dev/null | grep -qx minio`,
    buildCmd: (rt, pw, reinst) =>
      wrapContainerCmd(
        rt,
        `mkdir -p /srv/data/minio && ${reinst ? `${rt} rm -f minio 2>/dev/null || true && ` : ''}${rt} run -d --restart=always --network koma-net --name minio -v /srv/data/minio:/data -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 -e MINIO_ROOT_USER=admin -e 'MINIO_ROOT_PASSWORD=${sanitizePassword(pw)}' quay.io/minio/minio:RELEASE server /data --console-address :9001`,
      ),
  },
  {
    id: 'fail2ban',
    name: 'Fail2Ban',
    tag: 'Security',
    checkCmd: () => 'command -v fail2ban-client',
    buildCmd: () =>
      'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y fail2ban && systemctl enable --now fail2ban',
  },
];

interface StorePageProps {
  node: NodeItem | null;
  toast: (msg: string) => void;
}

type StoreCacheVal = { map: Record<string, boolean>; rt: 'podman' | 'docker' | null };
const storeCache = new Map<string, StoreCacheVal>();

export function StorePage({ node, toast }: StorePageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cached = sig ? storeCache.get(sig) : undefined;

  const [boundSig, setBoundSig] = useState(sig);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'available' | 'installed'>('all');
  const [installedMap, setInstalledMap] = useState<Record<string, boolean>>(cached?.map ?? {});
  const [activeRt, setActiveRt] = useState<'podman' | 'docker' | null>(cached?.rt ?? null);
  const [pendingSecret, setPendingSecret] = useState<{ recipe: Recipe; secret: string; reinstall: boolean } | null>(
    null,
  );

  // Live Access & User Management Modal state
  const [accessRecipe, setAccessRecipe] = useState<Recipe | null>(null);
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessInfo, setAccessInfo] = useState<LiveAccessInfo | null>(null);
  const [showPass, setShowPass] = useState(false);
  const [newAdminPass, setNewAdminPass] = useState('');
  const [updatingPass, setUpdatingPass] = useState(false);
  const [newUserName, setNewUserName] = useState('');
  const [newUserPass, setNewUserPass] = useState('');
  const [creatingUser, setCreatingUser] = useState(false);

  if (boundSig !== sig) {
    setBoundSig(sig);
    setInstalledMap(cached?.map ?? {});
    setActiveRt(cached?.rt ?? null);
    setAccessRecipe(null);
    setAccessInfo(null);
  }

  const storeTaskKey = `store:${sig}`;
  const storeTask = useTask(storeTaskKey);
  const [modalClosedManually, setModalClosedManually] = useState(false);

  const activeSigRef = useRef(sig);
  activeSigRef.current = sig;

  const copyText = (val: string, label: string) => {
    navigator.clipboard
      ?.writeText(val)
      .then(() => toast(`Copied ${label}`))
      .catch(() => toast('Clipboard permission denied'));
  };

  const probeInstalled = async () => {
    if (!node) {
      setInstalledMap({});
      setActiveRt(null);
      return;
    }
    const reqSig = sig;
    const rtDetect =
      'RT=$(command -v podman >/dev/null 2>&1 && echo podman || (command -v docker >/dev/null 2>&1 && echo docker || echo none)); echo "RT:$RT"';
    const checks = RECIPES.map((r) => {
      const c = r.needsContainerRuntime ? r.checkCmd('$RT') : r.checkCmd('podman');
      return `(${c} >/dev/null 2>&1 && echo "OK:${r.id}") || true`;
    }).join('; ');

    try {
      const res = await api.exec(node.id, `${rtDetect}; ${checks}`);
      if (activeSigRef.current !== reqSig) return;
      const next: Record<string, boolean> = {};
      let detectedRt: 'podman' | 'docker' | null = null;
      for (const line of res.stdout.split('\n')) {
        const t = line.trim();
        if (t === 'RT:podman') detectedRt = 'podman';
        else if (t === 'RT:docker') detectedRt = 'docker';
        else if (t.startsWith('OK:')) next[t.slice(3).trim()] = true;
      }
      storeCache.set(reqSig, { map: next, rt: detectedRt });
      setInstalledMap(next);
      setActiveRt(detectedRt);
    } catch {
      if (!storeCache.has(reqSig)) setInstalledMap({});
    }
  };

  useEffect(() => {
    if (sig && storeCache.has(sig)) {
      const c = storeCache.get(sig)!;
      setInstalledMap(c.map);
      setActiveRt(c.rt);
    }
    probeInstalled();
  }, [sig]);

  const loadAccessInfo = async (r: Recipe) => {
    if (!node || !r.containerName || !r.managedKind) return;
    const rt = activeRt || 'podman';
    setAccessLoading(true);
    try {
      const inspectRes = await api.exec(node.id, `${rt} inspect ${r.containerName}`);
      if (inspectRes.exit_code !== 0) {
        toast(`Failed to inspect ${r.containerName}`);
        setAccessLoading(false);
        return;
      }
      const arr = JSON.parse(inspectRes.stdout) as Array<{
        Config?: { Env?: string[]; Cmd?: string[] };
      }>;
      const cfg = arr[0]?.Config || {};
      const envs = cfg.Env || [];
      const cmds = cfg.Cmd || [];
      const findEnv = (key: string) => {
        const hit = envs.find((e) => e.startsWith(`${key}=`));
        return hit ? hit.slice(key.length + 1) : '';
      };

      let username = r.defaultUser || 'root';
      let usernameNote: string | undefined;
      let password = '';

      if (r.managedKind === 'mysql') {
        username = 'root';
        password = findEnv('MYSQL_ROOT_PASSWORD');
      } else if (r.managedKind === 'postgres') {
        username = findEnv('POSTGRES_USER') || 'postgres';
        password = findEnv('POSTGRES_PASSWORD');
      } else if (r.managedKind === 'redis') {
        username = 'default';
        usernameNote = 'default (or leave empty)';
        const rpIdx = cmds.findIndex((c) => c === '--requirepass');
        if (rpIdx >= 0 && cmds[rpIdx + 1]) {
          password = cmds[rpIdx + 1];
        }
      } else if (r.managedKind === 'rabbitmq') {
        username = findEnv('RABBITMQ_DEFAULT_USER') || 'admin';
        password = findEnv('RABBITMQ_DEFAULT_PASS');
      } else if (r.managedKind === 'minio') {
        username = findEnv('MINIO_ROOT_USER') || 'admin';
        password = findEnv('MINIO_ROOT_PASSWORD');
      }

      // Query live user accounts inside the container
      const safePw = sanitizePassword(password);
      let usersCmd = '';
      if (r.managedKind === 'mysql' && safePw) {
        usersCmd = `${rt} exec -e MYSQL_PWD='${safePw}' mysql8 mysql -N -B -uroot -e "SELECT user, host FROM mysql.user WHERE user NOT LIKE 'mysql.%' ORDER BY user;" 2>/dev/null || true`;
      } else if (r.managedKind === 'postgres') {
        usersCmd = `${rt} exec pg17 psql -U postgres -t -A -F '|' -c "SELECT rolname, CASE WHEN rolsuper THEN 'superuser' ELSE 'login' END FROM pg_roles WHERE rolcanlogin ORDER BY rolname;" 2>/dev/null || true`;
      } else if (r.managedKind === 'redis' && safePw) {
        usersCmd = `${rt} exec -e REDISCLI_AUTH='${safePw}' redis7 redis-cli --raw ACL USERS 2>/dev/null || true`;
      } else if (r.managedKind === 'rabbitmq') {
        usersCmd = `${rt} exec rabbitmq rabbitmqctl list_users --quiet 2>/dev/null || true`;
      }

      const users: { name: string; role: string }[] = [];
      if (usersCmd) {
        const uRes = await api.exec(node.id, usersCmd);
        for (const rawLine of uRes.stdout.split('\n')) {
          const line = rawLine.trim();
          if (!line) continue;
          if (r.managedKind === 'mysql') {
            const [u, h] = line.split(/\s+/);
            if (u) users.push({ name: u, role: `@${h || '%'}` });
          } else if (r.managedKind === 'postgres') {
            const [u, role] = line.split('|');
            if (u) users.push({ name: u, role: role || 'login' });
          } else if (r.managedKind === 'redis') {
            users.push({ name: line, role: line === 'default' ? 'default ACL' : 'ACL user' });
          } else if (r.managedKind === 'rabbitmq') {
            const [u, tags] = line.split(/\t+/);
            if (u) users.push({ name: u, role: tags || 'user' });
          }
        }
      } else if (r.managedKind === 'minio') {
        users.push({ name: username, role: 'root admin' });
      }

      setAccessInfo({
        containerName: r.containerName,
        host: '127.0.0.1',
        internalHost: r.containerName,
        port: r.defaultPort || '',
        username,
        usernameNote,
        password,
        users,
      });
      setNewAdminPass(password);
    } catch (e) {
      toast(`Inspect failed: ${String(e)}`);
    } finally {
      setAccessLoading(false);
    }
  };

  const openAccessModal = (r: Recipe) => {
    setAccessRecipe(r);
    setAccessInfo(null);
    setShowPass(false);
    setNewUserName('');
    setNewUserPass(generateStrongSecret(16));
    loadAccessInfo(r);
  };

  const handleUpdateAdminPassword = async () => {
    if (!node || !accessRecipe || !accessInfo || updatingPass) return;
    const nextPw = sanitizePassword(newAdminPass);
    if (nextPw.length < 6) {
      toast('Password must be at least 6 characters');
      return;
    }
    const oldPw = sanitizePassword(accessInfo.password);
    const rt = activeRt || 'podman';
    setUpdatingPass(true);

    let cmd = '';
    if (accessRecipe.managedKind === 'mysql') {
      cmd = `${rt} exec -e MYSQL_PWD='${oldPw}' mysql8 mysql -uroot -e "ALTER USER 'root'@'%' IDENTIFIED BY '${nextPw}'; ALTER USER 'root'@'localhost' IDENTIFIED BY '${nextPw}'; FLUSH PRIVILEGES;" && ${rt} rm -f mysql8 && ${rt} run -d --restart=always --network koma-net --name mysql8 -v /srv/data/mysql8:/var/lib/mysql -p 127.0.0.1:3306:3306 -e 'MYSQL_ROOT_PASSWORD=${nextPw}' mysql:8.0`;
    } else if (accessRecipe.managedKind === 'postgres') {
      cmd = `${rt} exec pg17 psql -U postgres -c "ALTER USER postgres WITH PASSWORD '${nextPw}';" && ${rt} rm -f pg17 && ${rt} run -d --restart=always --network koma-net --name pg17 -v /srv/data/pg17:/var/lib/postgresql/data -p 127.0.0.1:5432:5432 -e 'POSTGRES_PASSWORD=${nextPw}' pgvector/pgvector:pg17`;
    } else if (accessRecipe.managedKind === 'redis') {
      cmd = `(${rt} exec -e REDISCLI_AUTH='${oldPw}' redis7 redis-cli save >/dev/null 2>&1 || true) && ${rt} rm -f redis7 && ${rt} run -d --restart=always --network koma-net --name redis7 -v /srv/data/redis7:/data -p 127.0.0.1:6379:6379 redis:7.4-alpine --appendonly yes --requirepass '${nextPw}'`;
    } else if (accessRecipe.managedKind === 'rabbitmq') {
      cmd = `${rt} exec rabbitmq rabbitmqctl change_password '${accessInfo.username}' '${nextPw}' && ${rt} rm -f rabbitmq && ${rt} run -d --restart=always --network koma-net --name rabbitmq -v /srv/data/rabbitmq:/var/lib/rabbitmq -p 127.0.0.1:5672:5672 -p 127.0.0.1:15672:15672 -e RABBITMQ_DEFAULT_USER='${accessInfo.username}' -e 'RABBITMQ_DEFAULT_PASS=${nextPw}' rabbitmq:4.0-management-alpine`;
    } else if (accessRecipe.managedKind === 'minio') {
      cmd = `${rt} rm -f minio && ${rt} run -d --restart=always --network koma-net --name minio -v /srv/data/minio:/data -p 127.0.0.1:9000:9000 -p 127.0.0.1:9001:9001 -e MINIO_ROOT_USER='${accessInfo.username}' -e 'MINIO_ROOT_PASSWORD=${nextPw}' quay.io/minio/minio:RELEASE server /data --console-address :9001`;
    }

    try {
      const res = await api.exec(node.id, cmd);
      if (res.exit_code === 0) {
        toast(`Updated ${accessRecipe.name} password (data preserved)`);
        await loadAccessInfo(accessRecipe);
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
    if (!node || !accessRecipe || !accessInfo || creatingUser) return;
    const uName = sanitizeIdentifier(newUserName);
    const uPass = sanitizePassword(newUserPass);
    if (!uName || uPass.length < 6) {
      toast('Enter a valid username and 6+ char password');
      return;
    }
    const adminPw = sanitizePassword(accessInfo.password);
    const rt = activeRt || 'podman';
    setCreatingUser(true);

    let cmd = '';
    if (accessRecipe.managedKind === 'mysql') {
      cmd = `${rt} exec -e MYSQL_PWD='${adminPw}' mysql8 mysql -uroot -e "CREATE USER IF NOT EXISTS '${uName}'@'%' IDENTIFIED BY '${uPass}'; ALTER USER '${uName}'@'%' IDENTIFIED BY '${uPass}'; GRANT ALL PRIVILEGES ON *.* TO '${uName}'@'%'; FLUSH PRIVILEGES;"`;
    } else if (accessRecipe.managedKind === 'postgres') {
      cmd = `${rt} exec pg17 psql -U postgres -c "DO \\$\\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${uName}') THEN CREATE ROLE ${uName} LOGIN SUPERUSER PASSWORD '${uPass}'; ELSE ALTER ROLE ${uName} WITH LOGIN PASSWORD '${uPass}'; END IF; END \\$\\$;"`;
    } else if (accessRecipe.managedKind === 'redis') {
      cmd = `${rt} exec -e REDISCLI_AUTH='${adminPw}' redis7 redis-cli ACL SETUSER '${uName}' on '>${uPass}' '~*' '&*' '+@all'`;
    } else if (accessRecipe.managedKind === 'rabbitmq') {
      cmd = `(${rt} exec rabbitmq rabbitmqctl add_user '${uName}' '${uPass}' || ${rt} exec rabbitmq rabbitmqctl change_password '${uName}' '${uPass}') && ${rt} exec rabbitmq rabbitmqctl set_user_tags '${uName}' administrator && ${rt} exec rabbitmq rabbitmqctl set_permissions -p / '${uName}' '.*' '.*' '.*'`;
    }

    try {
      const res = await api.exec(node.id, cmd);
      if (res.exit_code === 0) {
        toast(`Saved account '${uName}' on ${accessRecipe.name}`);
        setNewUserName('');
        await loadAccessInfo(accessRecipe);
      } else {
        toast(`User update failed: ${(res.stderr || res.stdout).trim().slice(0, 80)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
    } finally {
      setCreatingUser(false);
    }
  };

  const executeRecipe = async (r: Recipe, secret: string, isReinstall: boolean) => {
    if (!node) return;
    const rt = activeRt || 'podman';
    const cmd = r.buildCmd(rt, secret, isReinstall);
    const displayCmd = secret ? cmd.split(secret).join('••••••••') : cmd;
    setPendingSecret(null);
    setModalClosedManually(false);

    await startStreamingTask({
      key: storeTaskKey,
      tab: 'store',
      label: `${r.name} · ${node.id}`,
      nodeId: node.id,
      command: cmd,
      headerLine: `$ ${displayCmd}\nStreaming live install on ${node.id}…\n\n`,
      onFinish: (res) => {
        if (res.exit_code === 0) {
          toast(`Installed ${r.name}`);
          probeInstalled();
        } else {
          toast(`${r.name} install failed`);
        }
      },
    });
  };

  const handleClickRecipe = (r: Recipe) => {
    if (!node) {
      toast('Connect an SSH host first');
      return;
    }
    if (r.needsContainerRuntime && !activeRt) {
      toast('Install Podman or Docker Engine first');
      return;
    }
    const isReinstall = !!installedMap[r.id];
    if (r.needsSecretLabel) {
      setPendingSecret({
        recipe: r,
        secret: generateStrongSecret(18),
        reinstall: isReinstall,
      });
      return;
    }
    executeRecipe(r, '', isReinstall);
  };

  const visible = RECIPES.filter((r) => {
    const inst = !!installedMap[r.id];
    if (filter === 'installed' && !inst) return false;
    if (filter === 'available' && inst) return false;
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return r.name.toLowerCase().includes(q) || r.tag.toLowerCase().includes(q);
  });

  const sshKeyPath = node?.key_path || '~/.ssh/id_ed25519';

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <h1 className="text-lg font-bold tracking-tight">Store</h1>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter packages…"
            className="w-44 sm:w-52 px-3 py-1.5 rounded-lg surface border hairline focus:outline-none focus:border-[var(--accent)]"
          />
          <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface">
            {(
              [
                ['all', 'All'],
                ['available', 'Available'],
                ['installed', 'Installed'],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k)}
                className={`${filter === k ? 'btn-primary' : 'seg-off'} px-3 py-1 text-center text-xs cursor-pointer`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {visible.length === 0 ? (
          <div className="col-span-full panel-card p-8 text-center text-xs ink-muted">No matching packages</div>
        ) : (
          visible.map((r) => {
            const inst = !!installedMap[r.id];
            const missingRt = Boolean(r.needsContainerRuntime && nodeId && !activeRt);
            const previewCmd = r.buildCmd(activeRt || 'podman', '<SECRET>', false);
            return (
              <div key={r.id} className="panel-card p-4 flex flex-col justify-between gap-3">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className={`${inst ? 'dot-healthy' : 'dot-off'} shrink-0`} />
                    <span className="font-bold text-sm truncate" title={r.name}>
                      {r.name}
                    </span>
                  </div>
                  <span className="mono text-[11px] font-medium px-2 py-0.5 rounded-md surface-alt border hairline ink-soft shrink-0">
                    {r.tag}
                  </span>
                </div>

                {inst && r.defaultUser && r.defaultPort ? (
                  <div className="mono text-[11px] ink-muted flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg surface-alt border hairline">
                    <span className="truncate">
                      user: <b className="ink">{r.defaultUser}</b> · 127.0.0.1:{r.defaultPort}
                    </span>
                  </div>
                ) : (
                  <div className="mono text-[11px] ink-muted truncate" title={previewCmd}>
                    $ {previewCmd}
                  </div>
                )}

                <div className="flex items-center justify-between pt-1 gap-2">
                  <span className="text-[11px] ink-muted">
                    {inst
                      ? 'Installed'
                      : missingRt
                        ? 'Requires Podman / Docker'
                        : activeRt && r.needsContainerRuntime
                          ? `via ${activeRt === 'podman' ? 'Podman' : 'Docker'}`
                          : 'Ready'}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {inst && r.managedKind && (
                      <button
                        type="button"
                        onClick={() => openAccessModal(r)}
                        className="btn-accent px-2.5 py-1 text-xs inline-flex items-center gap-1 cursor-pointer"
                      >
                        <KeyRound size={11} />
                        <span>Access</span>
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={missingRt}
                      onClick={() => handleClickRecipe(r)}
                      className={`${inst ? 'btn-ghost' : 'btn-primary'} px-3 py-1 text-center text-xs cursor-pointer disabled:opacity-40`}
                    >
                      {inst ? 'Recreate' : 'Install'}
                    </button>
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Live Credentials, SSH Tunnel & User Management Modal */}
      <Modal
        open={!!accessRecipe}
        title={accessRecipe ? `${accessRecipe.name} · Access & Users` : 'Access & Users'}
        onClose={() => setAccessRecipe(null)}
      >
        {accessLoading || !accessInfo ? (
          <TermSkeleton lines={6} />
        ) : (
          <div className="space-y-4 text-xs">
            {/* 1. Service Credentials */}
            <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
              <div className="flex items-center justify-between">
                <span className="font-semibold flex items-center gap-1.5">
                  <ShieldCheck size={13} className="text-ok" />
                  <span>Database / Service Credentials</span>
                </span>
                <button
                  type="button"
                  onClick={() => accessRecipe && loadAccessInfo(accessRecipe)}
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
                    <div className="font-semibold truncate">{accessInfo.host}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(accessInfo.host, 'Host')}
                    className="btn-ghost p-1.5 cursor-pointer"
                  >
                    <Copy size={11} />
                  </button>
                </div>

                <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[10px] ink-muted">Port (Internal host: {accessInfo.internalHost})</div>
                    <div className="font-semibold truncate">{accessInfo.port}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(accessInfo.port.split(' ')[0], 'Port')}
                    className="btn-ghost p-1.5 cursor-pointer"
                  >
                    <Copy size={11} />
                  </button>
                </div>

                <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[10px] ink-muted">Username</div>
                    <div className="font-semibold truncate">{accessInfo.usernameNote || accessInfo.username}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => copyText(accessInfo.username, 'Username')}
                    className="btn-ghost p-1.5 cursor-pointer"
                  >
                    <Copy size={11} />
                  </button>
                </div>

                <div className="p-2 rounded-lg surface-alt border hairline flex items-center justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="text-[10px] ink-muted">Password</div>
                    <div className="font-semibold truncate">
                      {showPass ? accessInfo.password || '(empty)' : '••••••••••••••••'}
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
                      onClick={() => copyText(accessInfo.password, 'Password')}
                      className="btn-ghost p-1.5 cursor-pointer"
                      title="Copy password"
                    >
                      <Copy size={11} />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* 2. SSH Tunnel Parameters (Navicat / Redis Insight / DataGrip) */}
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
                      title="Copy key file path"
                    >
                      <Copy size={11} />
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* 3. Update Primary Password (preserves /srv/data/* volume) */}
            <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
              <div className="font-semibold">
                Change Primary Password (<span className="mono">{accessInfo.username}</span>) · Data Preserved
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
                  onClick={handleUpdateAdminPassword}
                  className="btn-accent px-3 py-1.5 cursor-pointer disabled:opacity-50"
                >
                  {updatingPass ? 'Updating…' : 'Save Password'}
                </button>
              </div>
            </div>

            {/* 4. Live Accounts List & Create New Account */}
            <div className="rounded-xl border hairline p-3.5 space-y-2.5 surface">
              <div className="flex items-center justify-between">
                <span className="font-semibold flex items-center gap-1.5">
                  <UserPlus size={13} className="ink-muted" />
                  <span>Active Accounts ({accessInfo.users.length})</span>
                </span>
              </div>

              {accessInfo.users.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {accessInfo.users.map((u, idx) => (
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

              {accessRecipe?.managedKind !== 'minio' && (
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
        )}
      </Modal>

      <Modal
        open={!!pendingSecret}
        title={pendingSecret ? `${pendingSecret.recipe.name} · Credentials` : 'Credentials'}
        compact
        onClose={() => setPendingSecret(null)}
      >
        {pendingSecret && (
          <div className="space-y-4 text-xs">
            {pendingSecret.recipe.defaultUser && (
              <div className="p-2.5 rounded-lg surface-alt border hairline mono flex items-center justify-between">
                <span className="ink-muted">Default Username</span>
                <span className="font-semibold">{pendingSecret.recipe.defaultUser}</span>
              </div>
            )}
            <div>
              <label className="text-[11px] font-medium ink-muted block mb-1">
                {pendingSecret.recipe.needsSecretLabel}
              </label>
              <div className="flex gap-2">
                <input
                  value={pendingSecret.secret}
                  onChange={(e) => setPendingSecret({ ...pendingSecret, secret: e.target.value })}
                  className="flex-1 px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
                <button
                  type="button"
                  onClick={() => copyText(pendingSecret.secret, 'Password')}
                  className="btn-ghost px-3 py-2 cursor-pointer"
                >
                  Copy
                </button>
              </div>
              <div className="text-[11px] ink-muted mt-1.5">
                You can view or change this password anytime later via <b>Store → Access</b>.
              </div>
            </div>
            {pendingSecret.reinstall && (
              <div className="text-[11px] accent font-medium">
                Recreating will replace the running {pendingSecret.recipe.containerName} container while keeping /srv/data/{pendingSecret.recipe.containerName}.
              </div>
            )}
            <div className="flex justify-end gap-2 pt-3 border-t hairline">
              <button
                type="button"
                onClick={() => setPendingSecret(null)}
                className="btn-ghost px-3 py-1.5 cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={pendingSecret.secret.trim().length < 6}
                onClick={() =>
                  executeRecipe(pendingSecret.recipe, pendingSecret.secret.trim(), pendingSecret.reinstall)
                }
                className="btn-accent px-4 py-1.5 cursor-pointer disabled:opacity-40"
              >
                Install
              </button>
            </div>
          </div>
        )}
      </Modal>

      {storeTask && modalClosedManually && (
        <div className="panel-card px-4 py-2.5 flex items-center justify-between text-xs">
          <span className="inline-flex items-center gap-2 font-medium">
            <span className={storeTask.running ? 'dot-focus' : 'dot-healthy'} />
            {storeTask.label} —{' '}
            {storeTask.running ? `Installing · ${storeTask.elapsedSec}s` : `Finished (exit ${storeTask.exitCode})`}
          </span>
          <button
            type="button"
            onClick={() => setModalClosedManually(false)}
            className="btn-ghost px-2.5 py-1 text-xs cursor-pointer"
          >
            View Log
          </button>
        </div>
      )}

      <Modal
        open={Boolean(storeTask && !modalClosedManually)}
        title={
          storeTask ? `${storeTask.label}${storeTask.running ? ` · ${storeTask.elapsedSec}s` : ''}` : 'Install Log'
        }
        onClose={() => {
          if (storeTask?.running) {
            setModalClosedManually(true);
          } else {
            clearTask(storeTaskKey);
          }
        }}
      >
        <pre
          className="flex-1 p-4 mono text-xs leading-6 whitespace-pre-wrap rounded-lg overflow-auto"
          style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
        >
          {storeTask?.log}
        </pre>
      </Modal>
    </section>
  );
}
