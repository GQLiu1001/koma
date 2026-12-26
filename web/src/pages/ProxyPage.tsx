import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';

interface RouteRow {
  host: string;
  upstream: string;
  https: boolean;
}

interface ProxyPageProps {
  nodeId: string;
  engine: 'caddy' | 'nginx';
  onChangeEngine: (eng: 'caddy' | 'nginx') => void;
  onOpenCerts: () => void;
  toast: (msg: string) => void;
}

const INSTALL_CMDS: Record<'caddy' | 'nginx', string> = {
  caddy: 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y caddy && systemctl enable --now caddy',
  nginx: 'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx && systemctl enable --now nginx',
};

type ProxyCacheEntry = { status: 'ready' | 'missing'; raw: string; ver: string };
const proxyCache = new Map<string, ProxyCacheEntry>();
let persistedRoutesMap: Record<string, RouteRow[]> | null = null;

export function ProxyPage({ nodeId, engine, onChangeEngine, onOpenCerts, toast }: ProxyPageProps) {
  const key = `${nodeId}:${engine}`;
  const hit = nodeId ? proxyCache.get(key) : undefined;

  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'missing'>(
    !nodeId ? 'idle' : hit ? hit.status : 'loading',
  );
  const [ver, setVer] = useState(hit?.ver || '');
  const [routesMap, setRoutesMap] = useState<Record<string, RouteRow[]>>(persistedRoutesMap ?? {});
  const routes = routesMap[key] ?? [];
  const [remoteRaw, setRemoteRaw] = useState(hit?.raw || '');
  const [installing, setInstalling] = useState(false);
  const [installLog, setInstallLog] = useState('');

  const [addOpen, setAddOpen] = useState(false);
  const [host, setHost] = useState('');
  const [upstream, setUpstream] = useState('127.0.0.1:8080');
  const [https, setHttps] = useState(true);

  useEffect(() => {
    api
      .getState<Record<string, RouteRow[]>>('proxy_routes')
      .then((res) => {
        if (res.exists && res.value && typeof res.value === 'object') {
          persistedRoutesMap = res.value;
          setRoutesMap(res.value);
        }
      })
      .catch(() => {});
  }, []);

  const saveRoutesForKey = (nextList: RouteRow[]) => {
    const nextMap = { ...routesMap, [key]: nextList };
    persistedRoutesMap = nextMap;
    setRoutesMap(nextMap);
    api.setState('proxy_routes', nextMap).catch(() => toast('ERR // SAVE FAILED'));
  };

  const probeEngine = async (forceSpinner = false) => {
    if (!nodeId) {
      setStatus('idle');
      return;
    }
    const k = `${nodeId}:${engine}`;
    const c = proxyCache.get(k);
    if (c && !forceSpinner) {
      setStatus(c.status);
      setRemoteRaw(c.raw);
      setVer(c.ver);
    } else {
      setStatus('loading');
    }

    const checkCmd =
      engine === 'caddy'
        ? 'if command -v caddy >/dev/null 2>&1; then echo "OK:$(caddy version | head -n1)"; cat /etc/caddy/Caddyfile 2>/dev/null || true; else echo "MISSING"; fi'
        : 'if command -v nginx >/dev/null 2>&1; then echo "OK:$(nginx -v 2>&1)"; cat /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/* 2>/dev/null || true; else echo "MISSING"; fi';

    try {
      const res = await api.exec(nodeId, checkCmd);
      const lines = res.stdout.split('\n');
      const first = (lines[0] || '').trim();
      if (first.startsWith('OK:')) {
        const version = first.slice(3).trim();
        const raw = lines.slice(1).join('\n').trim();
        proxyCache.set(k, { status: 'ready', raw, ver: version });
        setVer(version);
        setRemoteRaw(raw);
        setStatus('ready');
      } else {
        proxyCache.set(k, { status: 'missing', raw: '', ver: '' });
        setVer('');
        setRemoteRaw('');
        setStatus('missing');
      }
    } catch {
      setStatus('missing');
    }
  };

  useEffect(() => {
    setInstallLog('');
    probeEngine(false);
  }, [nodeId, engine]);

  const handleInstall = async () => {
    if (!nodeId || installing) return;
    setInstalling(true);
    setInstallLog(`$ ${INSTALL_CMDS[engine]}\nInstalling ${engine} on ${nodeId}...`);
    try {
      const res = await api.exec(nodeId, INSTALL_CMDS[engine]);
      if (res.exit_code === 0) {
        toast(`INSTALLED // ${engine.toUpperCase()}`);
        probeEngine(true);
      } else {
        setInstallLog(`${res.stdout}\n${res.stderr}`);
        toast(`ERR // ${engine.toUpperCase()} INSTALL FAILED`);
      }
    } finally {
      setInstalling(false);
    }
  };

  const generated = routes
    .map((r) =>
      engine === 'nginx'
        ? `server {\n    listen ${r.https ? '443 ssl http2' : '80'};\n    server_name ${r.host};\n    location / {\n        proxy_pass http://${r.upstream};\n    }\n}`
        : `${r.https ? '' : 'http://'}${r.host} {\n    reverse_proxy ${r.upstream}\n}`,
    )
    .join('\n\n');

  const previewText = routes.length > 0 ? generated : remoteRaw || '# Empty configuration';

  const reloadRemote = async () => {
    if (!nodeId) return;
    const cmd =
      engine === 'nginx' ? 'nginx -t && systemctl reload nginx' : 'caddy reload --config /etc/caddy/Caddyfile';
    const res = await api.exec(nodeId, cmd);
    toast(res.exit_code === 0 ? `${engine.toUpperCase()} RELOADED` : `ERR // ${engine.toUpperCase()} RELOAD FAILED`);
  };

  const saveRoute = () => {
    if (!host.trim() || !upstream.trim()) return;
    saveRoutesForKey([...routes, { host: host.trim(), upstream: upstream.trim(), https }]);
    setHost('');
    setAddOpen(false);
    toast(`SAVED ROUTE // ${host.trim()}`);
  };

  const headerBar = (
    <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
      <div className="flex items-center gap-3">
        <h1 className="text-xl font-extrabold tracking-tight uppercase">PROXY</h1>
        <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface mono text-xs">
          <button
            type="button"
            onClick={() => onChangeEngine('caddy')}
            className={`w-20 py-1 text-center text-[11px] cursor-pointer ${engine === 'caddy' ? 'btn-primary' : 'seg-off'}`}
          >
            CADDY
          </button>
          <button
            type="button"
            onClick={() => onChangeEngine('nginx')}
            className={`w-20 py-1 text-center text-[11px] cursor-pointer ${engine === 'nginx' ? 'btn-primary' : 'seg-off'}`}
          >
            NGINX
          </button>
        </div>
        {status === 'ready' && ver && (
          <span className="hidden sm:inline mono text-[11px] font-bold ink-muted truncate max-w-44" title={ver}>
            {ver}
          </span>
        )}
      </div>
      {status === 'ready' ? (
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => probeEngine(false)}
            className="btn-ghost w-20 py-1.5 text-center text-xs mono uppercase cursor-pointer"
          >
            PULL
          </button>
          <button
            type="button"
            onClick={onOpenCerts}
            className="btn-ghost w-24 py-1.5 text-center text-xs mono tracking-[0.12em] uppercase cursor-pointer"
          >
            CERTS
          </button>
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="btn-accent w-24 py-1.5 text-center text-xs mono tracking-[0.12em] uppercase cursor-pointer"
          >
            + ROUTE
          </button>
        </div>
      ) : (
        <span className="mono text-[11px] font-bold ink-muted inline-flex items-center gap-1.5">
          <span className={status === 'loading' ? 'dot-live' : 'dot-off'} />
          {status === 'loading' ? 'CHECKING' : 'NOT INSTALLED'}
        </span>
      )}
    </div>
  );

  if (!nodeId) {
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-8 text-center mono text-xs ink-muted">SELECT OR ADD AN SSH NODE FIRST</div>
      </section>
    );
  }

  if (status === 'idle' || status === 'loading') {
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-8 max-w-2xl mx-auto mt-4 space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-2">
              <span className="skel block h-5 w-24" />
              <span className="skel block h-3.5 w-48" />
            </div>
            <div className="flex items-center gap-2">
              <span className="skel h-9 w-20" />
              <span className="skel h-9 w-32" />
            </div>
          </div>
          <span className="skel block h-12 w-full rounded-lg" />
        </div>
      </section>
    );
  }

  if (status === 'missing') {
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-8 max-w-2xl mx-auto mt-4 space-y-5 mono">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-lg font-extrabold tracking-tight uppercase">{engine}</div>
              <div className="text-xs ink-muted mt-1">NOT DETECTED ON {nodeId.toUpperCase()}</div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => probeEngine(true)}
                className="btn-ghost px-3 py-2 text-xs uppercase cursor-pointer"
              >
                RETRY
              </button>
              <button
                type="button"
                disabled={installing}
                onClick={handleInstall}
                className="btn-accent w-32 py-2 text-center text-xs uppercase cursor-pointer"
              >
                {installing ? 'INSTALLING...' : 'INSTALL'}
              </button>
            </div>
          </div>
          <div
            className="rounded-lg p-3.5 text-xs break-all"
            style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
          >
            <span style={{ color: 'var(--accent)', fontWeight: 700 }}>$ </span>
            {INSTALL_CMDS[engine]}
          </div>
          {installLog && (
            <pre
              className="rounded-lg p-3.5 text-[11px] leading-5 max-h-56 overflow-y-auto whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {installLog}
            </pre>
          )}
        </div>
      </section>
    );
  }

  return (
    <section className="page-enter space-y-5">
      {headerBar}

      <div className="panel-card overflow-hidden">
        <table className="w-full table-fixed text-left border-collapse mono text-xs">
          <thead>
            <tr className="border-b hairline text-[10px] uppercase ink-muted surface-alt">
              <th className="py-2.5 px-3 font-bold w-[30%]">HOST</th>
              <th className="py-2.5 px-3 font-bold">UPSTREAM</th>
              <th className="py-2.5 px-3 font-bold hidden sm:table-cell w-[124px]">TLS</th>
              <th className="py-2.5 px-3 font-bold text-right w-[100px]">OP</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--line)]">
            {routes.length === 0 ? (
              <tr>
                <td colSpan={4} className="py-6 text-center ink-muted">
                  NO DRAFT ROUTES — SHOWING LIVE SERVER CONFIG BELOW
                </td>
              </tr>
            ) : (
              routes.map((r, idx) => (
                <tr key={`${r.host}-${idx}`} className="hover:bg-[var(--surface-alt)]">
                  <td className="py-2.5 px-3 font-bold truncate" title={r.host}>
                    {r.host}
                  </td>
                  <td className="py-2.5 px-3 ink-soft truncate" title={r.upstream}>
                    {r.upstream}
                  </td>
                  <td className="py-2.5 px-3 font-bold hidden sm:table-cell">
                    <span className="inline-flex items-center gap-1.5">
                      <span className={r.https ? 'dot-live' : 'dot-off'} />
                      {r.https ? 'AUTO HTTPS' : 'HTTP ONLY'}
                    </span>
                  </td>
                  <td className="py-2.5 px-3 text-right">
                    <button
                      type="button"
                      onClick={() => saveRoutesForKey(routes.filter((_, i) => i !== idx))}
                      className="btn-ghost w-14 py-1 text-center text-[11px] uppercase cursor-pointer"
                    >
                      DEL
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div
        className="border strong-border rounded-xl overflow-hidden"
        style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
      >
        <div className="px-4 py-2 border-b border-white/10 flex justify-between mono text-[11px]">
          <span className="font-bold" style={{ color: 'var(--term-muted)' }}>
            {engine === 'nginx' ? '/etc/nginx/conf.d/*.conf' : '/etc/caddy/Caddyfile'}
          </span>
          <button type="button" onClick={reloadRemote} className="font-bold accent underline cursor-pointer">
            RELOAD
          </button>
        </div>
        <pre className="p-4 mono text-xs leading-6 h-72 overflow-y-auto whitespace-pre-wrap break-all">
          {previewText}
        </pre>
      </div>

      <Modal open={addOpen} title="ROUTE // NEW" compact onClose={() => setAddOpen(false)}>
        <div className="space-y-4 mono text-xs">
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">DOMAIN</label>
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="api.example.com"
              className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">UPSTREAM</label>
            <input
              value={upstream}
              onChange={(e) => setUpstream(e.target.value)}
              className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input type="checkbox" checked={https} onChange={(e) => setHttps(e.target.checked)} />
            <span className="font-bold">AUTO HTTPS (ACME)</span>
          </label>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button type="button" onClick={() => setAddOpen(false)} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
              CANCEL
            </button>
            <button type="button" onClick={saveRoute} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              ADD
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
