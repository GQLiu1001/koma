import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { clearTask, startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { nodeSignature, type NodeItem } from '../types/koma';

interface RouteRow {
  host: string;
  upstream: string;
  https: boolean;
}

interface ProxyPageProps {
  node: NodeItem | null;
  engine: 'caddy' | 'nginx';
  onChangeEngine: (eng: 'caddy' | 'nginx') => void;
  onOpenCerts: () => void;
  toast: (msg: string) => void;
}

const INSTALL_CMDS: Record<'caddy' | 'nginx', string> = {
  caddy:
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y caddy && systemctl enable --now caddy',
  nginx:
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx && systemctl enable --now nginx',
};

type ProxyCacheEntry = { status: 'ready' | 'missing' | 'error'; raw: string; ver: string; err: string };
const proxyCache = new Map<string, ProxyCacheEntry>();
let persistedRoutesMap: Record<string, RouteRow[]> | null = null;

export function ProxyPage({ node, engine, onChangeEngine, onOpenCerts, toast }: ProxyPageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cacheKey = `${sig}:${engine}`;
  const stateKey = `${nodeId}:${engine}`;
  const hit = sig ? proxyCache.get(cacheKey) : undefined;

  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'missing' | 'error'>(
    !nodeId ? 'idle' : hit ? hit.status : 'loading',
  );
  const [ver, setVer] = useState(hit?.ver || '');
  const [errMsg, setErrMsg] = useState(hit?.err || '');
  const [routesMap, setRoutesMap] = useState<Record<string, RouteRow[]>>(persistedRoutesMap ?? {});
  const routes = routesMap[stateKey] ?? [];
  const [remoteRaw, setRemoteRaw] = useState(hit?.raw || '');
  const [applying, setApplying] = useState(false);
  const installTaskKey = `proxy-install:${cacheKey}`;
  const installTask = useTask(installTaskKey);
  const installing = Boolean(installTask?.running);
  const installLog = installTask?.log || '';

  const [addOpen, setAddOpen] = useState(false);
  const [host, setHost] = useState('');
  const [upstream, setUpstream] = useState('127.0.0.1:8080');
  const [https, setHttps] = useState(true);

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  const syncRoutesState = () => {
    api
      .getState<Record<string, RouteRow[]>>('proxy_routes')
      .then((res) => {
        if (res.exists && res.value && typeof res.value === 'object') {
          persistedRoutesMap = res.value;
          setRoutesMap(res.value);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    syncRoutesState();
    const onFocus = () => syncRoutesState();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  // Atomic per-(nodeId:engine) patch so multi-window edits never clobber other nodes!
  const saveRoutesForKey = async (nextList: RouteRow[]) => {
    try {
      const res = await api.patchState<Record<string, RouteRow[]>>('proxy_routes', stateKey, nextList);
      persistedRoutesMap = res.value;
      setRoutesMap(res.value);
    } catch {
      toast('ERR // SAVE ROUTES FAILED');
    }
  };

  const probeEngine = async (forceSpinner = false) => {
    if (!node) {
      setStatus('idle');
      return;
    }
    const reqCacheKey = `${sig}:${engine}`;
    const c = proxyCache.get(reqCacheKey);
    if (c && !forceSpinner) {
      setStatus(c.status);
      setRemoteRaw(c.raw);
      setVer(c.ver);
      setErrMsg(c.err);
    } else {
      setStatus('loading');
    }

    const checkCmd =
      engine === 'caddy'
        ? 'if command -v caddy >/dev/null 2>&1; then echo "OK:$(caddy version | head -n1)"; cat /etc/caddy/Caddyfile /etc/caddy/conf.d/*.caddy 2>/dev/null || true; else echo "MISSING"; fi'
        : 'if command -v nginx >/dev/null 2>&1; then echo "OK:$(nginx -v 2>&1)"; cat /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/* 2>/dev/null || true; else echo "MISSING"; fi';

    try {
      const res = await api.exec(node.id, checkCmd);
      if (activeKeyRef.current !== reqCacheKey) return;
      if (res.exit_code !== 0 && !res.stdout.trim()) {
        const err = res.stderr.trim() || `SSH exit ${res.exit_code}`;
        proxyCache.set(reqCacheKey, { status: 'error', raw: '', ver: '', err });
        setErrMsg(err);
        setStatus('error');
        return;
      }
      const lines = res.stdout.split('\n');
      const first = (lines[0] || '').trim();
      if (first.startsWith('OK:')) {
        const version = first.slice(3).trim();
        const raw = lines.slice(1).join('\n').trim();
        proxyCache.set(reqCacheKey, { status: 'ready', raw, ver: version, err: '' });
        setVer(version);
        setRemoteRaw(raw);
        setErrMsg('');
        setStatus('ready');
      } else if (first === 'MISSING') {
        proxyCache.set(reqCacheKey, { status: 'missing', raw: '', ver: '', err: '' });
        setVer('');
        setRemoteRaw('');
        setErrMsg('');
        setStatus('missing');
      } else {
        const err = res.stderr.trim() || 'Probe returned unexpected output';
        proxyCache.set(reqCacheKey, { status: 'error', raw: '', ver: '', err });
        setErrMsg(err);
        setStatus('error');
      }
    } catch (e) {
      if (activeKeyRef.current !== reqCacheKey) return;
      const err = String(e);
      proxyCache.set(reqCacheKey, { status: 'error', raw: '', ver: '', err });
      setErrMsg(err);
      setStatus('error');
    }
  };

  useEffect(() => {
    if (installTask?.running) {
      setStatus('missing');
      return;
    }
    probeEngine(false);
  }, [cacheKey, installTask?.running]);

  const handleInstall = async () => {
    if (!node || installing) return;
    const reqNodeId = node.id;
    const reqCacheKey = cacheKey;
    await startStreamingTask({
      key: installTaskKey,
      tab: 'proxy',
      label: `${engine.toUpperCase()} · ${reqNodeId}`,
      nodeId: reqNodeId,
      command: INSTALL_CMDS[engine],
      headerLine: `$ ${INSTALL_CMDS[engine]}\nStreaming live install output from ${reqNodeId}...\n\n`,
      onFinish: async (res) => {
        if (res.exit_code === 0) {
          proxyCache.delete(reqCacheKey);
          clearTask(installTaskKey);
          toast(`INSTALLED // ${engine.toUpperCase()} ON ${reqNodeId.toUpperCase()}`);
          if (activeKeyRef.current === reqCacheKey) {
            probeEngine(true);
          }
        } else {
          toast(`ERR // ${engine.toUpperCase()} INSTALL FAILED`);
        }
      },
    });
  };

  const generated = routes
    .map((r) =>
      engine === 'nginx'
        ? `server {\n    listen 80;\n    server_name ${r.host};\n    location / {\n        proxy_pass http://${r.upstream};\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n    }\n}`
        : `${r.https ? '' : 'http://'}${r.host} {\n    reverse_proxy ${r.upstream}\n}`,
    )
    .join('\n\n');

  const targetConfPath = engine === 'nginx' ? '/etc/nginx/conf.d/koma-routes.conf' : '/etc/caddy/Caddyfile';
  const previewText = routes.length > 0 ? `#AGED_ROUTES (${targetConfPath})\n${generated}` : remoteRaw || '# Empty configuration';

  const applyAndReload = async () => {
    if (!node || applying) return;
    setApplying(true);
    try {
      if (routes.length > 0) {
        // Backup existing file, upload atomically, validate config, reload, or rollback on validation error!
        await api.exec(node.id, `cp -f '${targetConfPath}' '${targetConfPath}.koma.bak' 2>/dev/null || true`);
        const file = new File([generated + '\n'], 'proxy.conf', { type: 'text/plain' });
        await api.uploadFile(node.id, targetConfPath, file);

        const validateAndReload =
          engine === 'nginx'
            ? `if nginx -t 2>&1; then systemctl reload nginx; else cp -f '${targetConfPath}.koma.bak' '${targetConfPath}' 2>/dev/null || rm -f '${targetConfPath}'; exit 1; fi`
            : `if caddy validate --config /etc/caddy/Caddyfile 2>&1; then systemctl reload caddy || caddy reload --config /etc/caddy/Caddyfile; else cp -f '${targetConfPath}.koma.bak' '${targetConfPath}' 2>/dev/null || true; exit 1; fi`;

        const res = await api.exec(node.id, validateAndReload);
        if (res.exit_code === 0) {
          toast(`APPLIED & RELOADED // ${engine.toUpperCase()}`);
          await probeEngine(false);
        } else {
          toast(`ERR // VALIDATION FAILED (ROLLED BACK): ${(res.stdout || res.stderr).trim().slice(0, 80)}`);
        }
      } else {
        const cmd =
          engine === 'nginx'
            ? 'nginx -t && systemctl reload nginx'
            : 'systemctl reload caddy || caddy reload --config /etc/caddy/Caddyfile';
        const res = await api.exec(node.id, cmd);
        toast(
          res.exit_code === 0
            ? `${engine.toUpperCase()} RELOADED`
            : `ERR // ${(res.stderr || res.stdout).trim().slice(0, 70)}`,
        );
      }
    } catch (e) {
      toast(`ERR // ${String(e)}`);
    } finally {
      setApplying(false);
    }
  };

  const saveRoute = async () => {
    const cleanHost = host.trim();
    const cleanUp = upstream.trim();
    if (!cleanHost || !cleanUp) return;
    await saveRoutesForKey([...routes, { host: cleanHost, upstream: cleanUp, https }]);
    setHost('');
    setAddOpen(false);
    toast(`DRAFT ADDED — CLICK APPLY & RELOAD TO PUSH TO ${nodeId.toUpperCase()}`);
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
          {status === 'loading' ? 'CHECKING' : status === 'error' ? 'SSH ERROR' : 'NOT INSTALLED'}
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

  if (status === 'missing' || status === 'error') {
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-8 max-w-2xl mx-auto mt-4 space-y-5 mono">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-lg font-extrabold tracking-tight uppercase">{engine}</div>
              <div className="text-xs ink-muted mt-1">
                {status === 'missing' ? `NOT DETECTED ON ${nodeId.toUpperCase()}` : errMsg}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => probeEngine(true)}
                className="btn-ghost px-3 py-2 text-xs uppercase cursor-pointer"
              >
                RETRY
              </button>
              {status === 'missing' && (
                <button
                  type="button"
                  disabled={installing}
                  onClick={handleInstall}
                  className="btn-accent w-40 py-2 text-center text-xs uppercase cursor-pointer disabled:opacity-75"
                >
                  {installing ? `INSTALLING · ${installTask?.elapsedSec ?? 0}S` : 'INSTALL'}
                </button>
              )}
            </div>
          </div>
          {status === 'missing' && (
            <div
              className="rounded-lg p-3.5 text-xs break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <span style={{ color: 'var(--accent)', fontWeight: 700 }}>$ </span>
              {INSTALL_CMDS[engine]}
            </div>
          )}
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
                  NO STAGED ROUTES — SHOWING LIVE SERVER CONFIG BELOW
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
                      <span className={r.https && engine === 'caddy' ? 'dot-live' : 'dot-off'} />
                      {r.https && engine === 'caddy' ? 'AUTO HTTPS' : 'HTTP :80'}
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
        <div className="px-4 py-2 border-b border-white/10 flex items-center justify-between gap-3 mono text-[11px]">
          <span className="font-bold truncate" style={{ color: 'var(--term-muted)' }}>
            {routes.length > 0 ? `STAGED → ${targetConfPath}` : engine === 'nginx' ? '/etc/nginx/conf.d/*.conf' : '/etc/caddy/Caddyfile'}
          </span>
          <div className="flex items-center gap-3 shrink-0">
            {routes.length > 0 && (
              <button
                type="button"
                onClick={() => saveRoutesForKey([])}
                className="font-bold hover:underline cursor-pointer"
                style={{ color: 'var(--term-muted)' }}
              >
                CLEAR STAGED
              </button>
            )}
            <button
              type="button"
              disabled={applying}
              onClick={applyAndReload}
              className="font-bold accent underline cursor-pointer disabled:opacity-50"
            >
              {applying ? 'APPLYING...' : routes.length > 0 ? 'APPLY & RELOAD' : 'RELOAD'}
            </button>
          </div>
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
          {engine === 'caddy' && (
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={https} onChange={(e) => setHttps(e.target.checked)} />
              <span className="font-bold">AUTO HTTPS (CADDY ACME)</span>
            </label>
          )}
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setAddOpen(false)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button type="button" onClick={saveRoute} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              STAGE
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
