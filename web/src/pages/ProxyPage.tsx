import { useState } from 'react';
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

export function ProxyPage({ nodeId, engine, onChangeEngine, onOpenCerts, toast }: ProxyPageProps) {
  const [routes, setRoutes] = useState<RouteRow[]>([]);
  const [remoteRaw, setRemoteRaw] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [host, setHost] = useState('');
  const [upstream, setUpstream] = useState('127.0.0.1:8080');
  const [https, setHttps] = useState(true);

  const generated = routes
    .map((r) =>
      engine === 'nginx'
        ? `server {\n    listen ${r.https ? '443 ssl http2' : '80'};\n    server_name ${r.host};\n    location / {\n        proxy_pass http://${r.upstream};\n    }\n}`
        : `${r.https ? '' : 'http://'}${r.host} {\n    reverse_proxy ${r.upstream}\n}`,
    )
    .join('\n\n');

  const previewText =
    routes.length > 0
      ? generated
      : remoteRaw || '# Click PULL to read live remote config from your SSH node, or click + ROUTE';

  const pullRemote = async () => {
    if (!nodeId) {
      toast('ERR // SELECT AN SSH NODE FIRST');
      return;
    }
    const cmd = engine === 'nginx' ? 'cat /etc/nginx/conf.d/*.conf 2>&1' : 'cat /etc/caddy/Caddyfile 2>&1';
    const res = await api.exec(nodeId, cmd);
    setRemoteRaw((res.stdout || res.stderr || '# empty').trim());
    toast(`PULLED // ${engine.toUpperCase()}`);
  };

  const reloadRemote = async () => {
    if (!nodeId) {
      toast('ERR // SELECT AN SSH NODE FIRST');
      return;
    }
    const cmd =
      engine === 'nginx' ? 'nginx -t && systemctl reload nginx' : 'caddy reload --config /etc/caddy/Caddyfile';
    const res = await api.exec(nodeId, cmd);
    toast(res.exit_code === 0 ? `${engine.toUpperCase()} RELOADED` : `ERR // ${engine.toUpperCase()} RELOAD FAILED`);
  };

  const saveRoute = () => {
    if (!host.trim() || !upstream.trim()) return;
    setRoutes([...routes, { host: host.trim(), upstream: upstream.trim(), https }]);
    setHost('');
    setAddOpen(false);
    toast(`ADDED ROUTE // ${host.trim()}`);
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3">
        <div className="flex items-center gap-3">
          <h1 className="text-xl font-extrabold tracking-tight">Proxy</h1>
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
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={pullRemote}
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
      </div>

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
                  NO ROUTES CONFIGURED — CLICK PULL TO READ SERVER CONFIG OR + ROUTE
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
                      onClick={() => setRoutes(routes.filter((_, i) => i !== idx))}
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
