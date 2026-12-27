import { useEffect, useRef, useState } from 'react';
import { ArrowRight, Copy, Globe, KeyRound, Lock, Plus, RefreshCw, ShieldCheck, Terminal } from 'lucide-react';
import { api } from '../api/client';
import { clearTask, startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { nodeSignature, nodeTargetFingerprint, type NodeItem } from '../types/koma';

export type ProxyEngine = 'caddy' | 'nginx' | 'singbox';

interface RouteRow {
  host: string;
  upstream: string;
  https: boolean;
}

interface RealityMeta {
  port: number;
  sni: string;
  uuid: string;
  public_key: string;
  short_id: string;
  bbr: boolean;
  running: boolean;
}

interface ProxyPageProps {
  node: NodeItem | null;
  engine: ProxyEngine;
  onChangeEngine: (eng: ProxyEngine) => void;
  onOpenCerts: () => void;
  toast: (msg: string) => void;
}

const INSTALL_CMDS: Record<'caddy' | 'nginx', string> = {
  caddy:
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y caddy && systemctl enable --now caddy',
  nginx:
    'DEBIAN_FRONTEND=noninteractive apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y nginx && systemctl enable --now nginx',
};

const SNI_PRESETS = ['www.apple.com', 'www.microsoft.com', 'dl.google.com', 'www.cloudflare.com'];

function buildSingboxProvisionScript(port: number, sni: string): string {
  const safePort = Math.max(1, Math.min(65535, port || 443));
  const safeSni = sni.replace(/[^a-zA-Z0-9.-]/g, '') || 'www.apple.com';
  return [
    'set -e',
    'echo "[1/4] Enabling Linux TCP BBR congestion control..."',
    'mkdir -p /etc/sysctl.d',
    'printf "net.core.default_qdisc=fq\\nnet.ipv4.tcp_congestion_control=bbr\\n" > /etc/sysctl.d/99-koma-bbr.conf',
    'sysctl --system >/dev/null 2>&1 || true',
    'if ! command -v sing-box >/dev/null 2>&1; then',
    '  echo "[2/4] Installing official sing-box package..."',
    '  curl -fsSL https://sing-box.app/install.sh | sh',
    'else',
    '  echo "[2/4] sing-box already installed ($(sing-box version | head -n1))"',
    'fi',
    'echo "[3/4] Generating VLESS + Reality x25519 keys & UUID..."',
    'UUID=$(sing-box generate uuid)',
    'KP=$(sing-box generate reality-keypair)',
    'PRIV=$(echo "$KP" | awk "/PrivateKey:/ {print \\$2}")',
    'PUB=$(echo "$KP" | awk "/PublicKey:/ {print \\$2}")',
    'SID=$(sing-box generate rand --hex 8)',
    'mkdir -p /etc/sing-box',
    `cat > /etc/sing-box/config.json.koma.tmp <<EOF
{
  "log": { "level": "warn", "timestamp": true },
  "inbounds": [
    {
      "type": "vless",
      "tag": "vless-reality-in",
      "listen": "::",
      "listen_port": ${safePort},
      "users": [
        { "uuid": "$UUID", "flow": "xtls-rprx-vision" }
      ],
      "tls": {
        "enabled": true,
        "server_name": "${safeSni}",
        "reality": {
          "enabled": true,
          "handshake": { "server": "${safeSni}", "server_port": 443 },
          "private_key": "$PRIV",
          "short_id": ["$SID"]
        }
      }
    }
  ],
  "outbounds": [
    { "type": "direct", "tag": "direct" }
  ]
}
EOF`,
    'chmod 600 /etc/sing-box/config.json.koma.tmp',
    'sing-box check -c /etc/sing-box/config.json.koma.tmp',
    'if [ -f /etc/sing-box/config.json ]; then cp -p /etc/sing-box/config.json /etc/sing-box/config.json.koma.bak; fi',
    'mv -f /etc/sing-box/config.json.koma.tmp /etc/sing-box/config.json',
    `cat > /etc/sing-box/koma-client.json.tmp <<EOF
{"port":${safePort},"sni":"${safeSni}","uuid":"$UUID","public_key":"$PUB","short_id":"$SID"}
EOF`,
    'chmod 600 /etc/sing-box/config.json /etc/sing-box/koma-client.json.tmp',
    `if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then ufw allow ${safePort}/tcp >/dev/null 2>&1 || true; fi`,
    'echo "[4/4] Starting sing-box systemd service..."',
    'if systemctl enable --now sing-box && systemctl restart sing-box; then',
    '  mv -f /etc/sing-box/koma-client.json.tmp /etc/sing-box/koma-client.json',
    'else',
    '  rm -f /etc/sing-box/koma-client.json.tmp',
    '  if [ -f /etc/sing-box/config.json.koma.bak ]; then cp -p /etc/sing-box/config.json.koma.bak /etc/sing-box/config.json && systemctl restart sing-box || true; fi',
    '  exit 17',
    'fi',
    'echo "DONE: VLESS + Reality is live!"',
  ].join('\n');
}

type ProxyCacheEntry = {
  status: 'ready' | 'unmanaged' | 'missing' | 'error';
  raw: string;
  ver: string;
  err: string;
  reality?: RealityMeta | null;
};
const proxyCache = new Map<string, ProxyCacheEntry>();
let persistedRoutesMap: Record<string, RouteRow[]> | null = null;

export function clearProxyCache() {
  proxyCache.clear();
}

interface LiveRouteRow {
  host: string;
  upstream: string;
  https: boolean;
  sourceFile: string;
  managedByRelease: boolean;
}

function parseLiveRoutes(raw: string, engine: 'caddy' | 'nginx'): LiveRouteRow[] {
  if (!raw.trim()) return [];
  const results: LiveRouteRow[] = [];
  const seen = new Set<string>();

  const sections: { file: string; body: string }[] = [];
  const markerRe = /^# --- (.+?) ---$/gm;
  let lastIdx = 0;
  let lastFile = engine === 'caddy' ? '/etc/caddy/Caddyfile' : '/etc/nginx/nginx.conf';
  let m: RegExpExecArray | null;
  while ((m = markerRe.exec(raw)) !== null) {
    if (m.index > lastIdx) {
      sections.push({ file: lastFile, body: raw.slice(lastIdx, m.index) });
    }
    lastFile = m[1].trim();
    lastIdx = m.index + m[0].length;
  }
  if (lastIdx < raw.length) {
    sections.push({ file: lastFile, body: raw.slice(lastIdx) });
  }

  for (const sec of sections) {
    const baseName = sec.file.split('/').pop() || sec.file;
    const cleaned = sec.body
      .split('\n')
      .map((line) => line.replace(/^\s*#.*$/, ''))
      .join('\n');

    if (engine === 'caddy') {
      const managedByRelease = /^koma-(?!routes\.caddy$).+\.caddy$/i.test(baseName);
      const blockRe = /([^\s{#][^\n{#]*?)\s*\{([^{}]*(?:\{[^{}]*\}[^{}]*)*)\}/g;
      let bm: RegExpExecArray | null;
      while ((bm = blockRe.exec(cleaned)) !== null) {
        const rawLabel = bm[1].trim();
        const body = bm[2];
        const rp = body.match(/reverse_proxy\s+([^\s;#\n}]+)/);
        if (!rp) continue;
        const upstream = rp[1].trim().replace(/^https?:\/\//i, '');
        for (const part of rawLabel.split(',')) {
          const site = part.trim();
          if (!site || site.startsWith('(')) continue;
          const isHttpOnly =
            /^http:\/\//i.test(site) ||
            site.startsWith(':') ||
            site === 'localhost' ||
            /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(site) ||
            !site.includes('.');
          const displayHost = site.replace(/^https?:\/\//i, '');
          const key = `${displayHost}->${upstream}`;
          if (!seen.has(key)) {
            seen.add(key);
            results.push({
              host: displayHost,
              upstream,
              https: !isHttpOnly,
              sourceFile: baseName,
              managedByRelease,
            });
          }
        }
      }
    } else {
      const managedByRelease = /^koma-(?!routes\.conf$).+\.conf$/i.test(baseName);
      const serverRe = /server\s*\{([\s\S]*?\n\s*\})/g;
      let sm: RegExpExecArray | null;
      const candidates = cleaned.includes('server {') || cleaned.includes('server{')
        ? (() => {
            const blocks: string[] = [];
            while ((sm = serverRe.exec(cleaned + '\n')) !== null) blocks.push(sm[1]);
            return blocks.length > 0 ? blocks : [cleaned];
          })()
        : [];
      for (const blk of candidates) {
        const sn = blk.match(/server_name\s+([^;]+);/);
        const pp = blk.match(/proxy_pass\s+https?:\/\/([^;\s/]+)[^;]*;/);
        if (!sn || !pp) continue;
        const isHttps = /listen\s+[^\n;]*443/.test(blk);
        const upstream = pp[1].trim();
        for (const h of sn[1].trim().split(/\s+/)) {
          if (!h || h === '_') continue;
          const key = `${h}->${upstream}`;
          if (!seen.has(key)) {
            seen.add(key);
            results.push({
              host: h,
              upstream,
              https: isHttps,
              sourceFile: baseName,
              managedByRelease,
            });
          }
        }
      }
    }
  }

  return results;
}

export function ProxyPage({ node, engine, onChangeEngine, onOpenCerts, toast }: ProxyPageProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cacheKey = `${sig}:${engine}`;
  const stateKey = `${nodeId}:${engine}`;
  const hit = sig ? proxyCache.get(cacheKey) : undefined;

  const [boundKey, setBoundKey] = useState(cacheKey);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'unmanaged' | 'missing' | 'error'>(
    !nodeId ? 'idle' : hit ? hit.status : 'loading',
  );
  const [ver, setVer] = useState(hit?.ver || '');
  const [errMsg, setErrMsg] = useState(hit?.err || '');
  const [realityMeta, setRealityMeta] = useState<RealityMeta | null>(hit?.reality ?? null);
  const [routesMap, setRoutesMap] = useState<Record<string, RouteRow[]>>(persistedRoutesMap ?? {});
  const routes = routesMap[stateKey] ?? [];
  const [remoteRaw, setRemoteRaw] = useState(hit?.raw || '');
  const [applying, setApplying] = useState(false);
  const [rawConfigOpen, setRawConfigOpen] = useState(false);
  const [confirmUnmanagedOverwrite, setConfirmUnmanagedOverwrite] = useState(false);

  // Synchronous Frame-0 reset before paint when switching Caddy / Nginx / Sing-box or SSH host
  if (boundKey !== cacheKey) {
    setBoundKey(cacheKey);
    setStatus(!nodeId ? 'idle' : hit ? hit.status : 'loading');
    setVer(hit?.ver || '');
    setErrMsg(hit?.err || '');
    setRealityMeta(hit?.reality ?? null);
    setRemoteRaw(hit?.raw || '');
    setConfirmUnmanagedOverwrite(false);
  }

  // Sing-box Reality setup state
  const [sbPort, setSbPort] = useState('443');
  const [sbSni, setSbSni] = useState('www.apple.com');

  const installTaskKey = `proxy-install:${cacheKey}`;
  const installTask = useTask(installTaskKey);
  const installing = Boolean(installTask?.running);
  const installLog = installTask?.log || '';

  const [addOpen, setAddOpen] = useState(false);
  const [host, setHost] = useState('');
  const [upstream, setUpstream] = useState('127.0.0.1:8080');
  const [https, setHttps] = useState(true);

  useEffect(() => {
    setAddOpen(false);
  }, [cacheKey]);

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

  const saveRoutesForKey = async (nextList: RouteRow[]) => {
    try {
      const res = await api.patchState<Record<string, RouteRow[]>>('proxy_routes', stateKey, nextList);
      persistedRoutesMap = res.value;
      setRoutesMap(res.value);
    } catch {
      toast('Failed to save routes');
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
      setRealityMeta(c.reality ?? null);
    } else {
      setStatus('loading');
    }

    const checkCmd =
      engine === 'singbox'
        ? 'if command -v sing-box >/dev/null 2>&1 && [ -f /etc/sing-box/koma-client.json ]; then echo "OK:$(sing-box version | head -n1)"; echo "ACTIVE:$(systemctl is-active sing-box 2>/dev/null || echo inactive)"; echo "BBR:$(sysctl -n net.ipv4.tcp_congestion_control 2>/dev/null || echo cubic)"; cat /etc/sing-box/koma-client.json; elif command -v sing-box >/dev/null 2>&1 && [ -f /etc/sing-box/config.json ]; then echo "UNMANAGED:$(sing-box version | head -n1)"; echo "ACTIVE:$(systemctl is-active sing-box 2>/dev/null || echo inactive)"; else echo "MISSING"; fi'
        : engine === 'caddy'
          ? 'if command -v caddy >/dev/null 2>&1; then echo "OK:$(caddy version | head -n1)"; for f in /etc/caddy/Caddyfile /etc/caddy/conf.d/*.caddy; do [ -f "$f" ] && echo "# --- $f ---" && cat "$f"; done; else echo "MISSING"; fi'
          : 'if command -v nginx >/dev/null 2>&1; then echo "OK:$(nginx -v 2>&1)"; for f in /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/*; do [ -f "$f" ] && echo "# --- $f ---" && cat "$f"; done; else echo "MISSING"; fi';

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
        if (engine === 'singbox') {
          const activeLine = lines.find((l) => l.startsWith('ACTIVE:')) || '';
          const bbrLine = lines.find((l) => l.startsWith('BBR:')) || '';
          const jsonLine = lines.find((l) => l.trim().startsWith('{')) || '{}';
          const parsed = JSON.parse(jsonLine) as {
            port?: number;
            sni?: string;
            uuid?: string;
            public_key?: string;
            short_id?: string;
          };
          const meta: RealityMeta = {
            port: parsed.port || 443,
            sni: parsed.sni || 'www.apple.com',
            uuid: parsed.uuid || '',
            public_key: parsed.public_key || '',
            short_id: parsed.short_id || '',
            bbr: bbrLine.includes('bbr'),
            running: activeLine.trim() === 'ACTIVE:active',
          };
          proxyCache.set(reqCacheKey, { status: 'ready', raw: jsonLine, ver: version, err: '', reality: meta });
          setVer(version);
          setRealityMeta(meta);
          setErrMsg('');
          setStatus('ready');
        } else {
          const raw = lines.slice(1).join('\n').trim();
          proxyCache.set(reqCacheKey, { status: 'ready', raw, ver: version, err: '' });
          setVer(version);
          setRemoteRaw(raw);
          setErrMsg('');
          setStatus('ready');
        }
      } else if (first.startsWith('UNMANAGED:')) {
        const version = first.slice('UNMANAGED:'.length).trim();
        const activeLine = (lines.find((l) => l.startsWith('ACTIVE:')) || '').replace('ACTIVE:', '').trim();
        proxyCache.set(reqCacheKey, {
          status: 'unmanaged',
          raw: activeLine,
          ver: version,
          err: '',
          reality: null,
        });
        setVer(version);
        setRemoteRaw(activeLine);
        setRealityMeta(null);
        setErrMsg('');
        setStatus('unmanaged');
      } else if (first === 'MISSING') {
        proxyCache.set(reqCacheKey, { status: 'missing', raw: '', ver: '', err: '' });
        setVer('');
        setRemoteRaw('');
        setRealityMeta(null);
        setErrMsg('');
        setStatus('missing');
      } else {
        const err = res.stderr.trim() || 'Unexpected probe output';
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

  const handleInstall = async (overridePort?: number, overrideSni?: string) => {
    if (!node || installing) return;
    if (engine === 'singbox' && status === 'unmanaged' && !confirmUnmanagedOverwrite) {
      toast('Confirm backup & overwrite of existing /etc/sing-box/config.json first');
      return;
    }
    const reqNodeId = node.id;
    const reqCacheKey = cacheKey;
    const effectivePort = overridePort ?? (parseInt(sbPort, 10) || 443);
    const effectiveSni = overrideSni ?? sbSni;
    const cmd =
      engine === 'singbox'
        ? buildSingboxProvisionScript(effectivePort, effectiveSni)
        : INSTALL_CMDS[engine];
    const labelName = engine === 'singbox' ? 'Sing-box Reality' : engine === 'caddy' ? 'Caddy' : 'Nginx';

    await startStreamingTask({
      key: installTaskKey,
      tab: 'proxy',
      label: `${labelName} · ${reqNodeId}`,
      nodeId: reqNodeId,
      command: cmd,
      headerLine: `Provisioning ${labelName} on ${reqNodeId}…\n\n`,
      onFinish: async (res) => {
        if (res.exit_code === 0) {
          setConfirmUnmanagedOverwrite(false);
          proxyCache.delete(reqCacheKey);
          clearTask(installTaskKey);
          toast(`${labelName} ready on ${reqNodeId}`);
          if (activeKeyRef.current === reqCacheKey) {
            probeEngine(true);
          }
        } else {
          toast(`${labelName} setup failed`);
        }
      },
    });
  };

  const copyToClipboard = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast(`Copied ${label}`);
    } catch {
      toast('Clipboard permission denied');
    }
  };

  const formatRoutesConfig = (list: RouteRow[], eng: 'caddy' | 'nginx') =>
    list
      .map((r) =>
        eng === 'nginx'
          ? `server {\n    listen 80;\n    server_name ${r.host};\n    location / {\n        proxy_pass http://${r.upstream};\n        proxy_set_header Host $host;\n        proxy_set_header X-Real-IP $remote_addr;\n    }\n}`
          : `${r.https ? '' : 'http://'}${r.host} {\n    reverse_proxy ${r.upstream}\n}`,
      )
      .join('\n\n');

  // Write KOMA-managed manual routes to dedicated drop-in files so pre-existing sites in /etc/caddy/Caddyfile or /etc/nginx/nginx.conf are NEVER overwritten!
  const komaDropInName = engine === 'nginx' ? 'koma-routes.conf' : 'koma-routes.caddy';
  const targetConfPath =
    engine === 'nginx' ? '/etc/nginx/conf.d/koma-routes.conf' : '/etc/caddy/conf.d/koma-routes.caddy';
  const liveConfigLabel =
    engine === 'nginx' ? '/etc/nginx/conf.d/*.conf' : '/etc/caddy/Caddyfile + conf.d/*.caddy';
  const liveRoutes = engine === 'singbox' ? [] : parseLiveRoutes(remoteRaw, engine);
  const existingManagedLiveRoutes: RouteRow[] =
    engine === 'singbox'
      ? []
      : liveRoutes
          .filter((lr) => !lr.managedByRelease && lr.sourceFile === komaDropInName)
          .map((lr) => ({ host: lr.host, upstream: lr.upstream, https: lr.https }));
  const mergedManagedRoutes: RouteRow[] = (() => {
    const seen = new Set<string>();
    const out: RouteRow[] = [];
    for (const r of [...existingManagedLiveRoutes, ...routes]) {
      const key = `${r.host}->${r.upstream}`;
      if (!seen.has(key)) {
        seen.add(key);
        out.push(r);
      }
    }
    return out;
  })();
  const generated =
    engine === 'singbox' ? '' : formatRoutesConfig(mergedManagedRoutes, engine);
  const previewText = routes.length > 0 ? generated : remoteRaw || '# Empty configuration';
  const stagedHostSet = new Set(routes.map((r) => `${r.host}->${r.upstream}`));
  const [armedRemoveLiveKey, setArmedRemoveLiveKey] = useState<string | null>(null);

  const applyAndReload = async () => {
    if (!node || applying || engine === 'singbox') return;
    const opNode = node;
    const opTarget = nodeTargetFingerprint(opNode);
    setApplying(true);
    try {
      // P0-04: When there are no staged draft routes, `Reload` MUST ONLY validate and reload the proxy daemon — NEVER delete remote koma-routes.*!
      if (routes.length === 0) {
        const reloadOnlyCmd =
          engine === 'nginx'
            ? 'nginx -t 2>&1 && systemctl reload nginx 2>&1'
            : 'caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 && (systemctl reload caddy 2>&1 || caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)';
        const res = await api.exec(opNode.id, reloadOnlyCmd, opTarget);
        if (res.exit_code === 0) {
          toast(`Reloaded ${engine}`);
          await probeEngine(false);
        } else {
          toast(`Reload failed: ${(res.stdout || res.stderr).trim().slice(0, 85)}`);
        }
        return;
      }

      const prepAndBackupCmd =
        engine === 'caddy'
          ? `set -e; mkdir -p /etc/caddy/conf.d; touch /etc/caddy/Caddyfile; grep -qF 'import /etc/caddy/conf.d/*.caddy' /etc/caddy/Caddyfile || printf '\\nimport /etc/caddy/conf.d/*.caddy\\n' >> /etc/caddy/Caddyfile; if [ -f '${targetConfPath}' ]; then cp -p '${targetConfPath}' '${targetConfPath}.koma.bak'; else rm -f '${targetConfPath}.koma.bak'; fi`
          : `set -e; mkdir -p /etc/nginx/conf.d; if [ -f '${targetConfPath}' ]; then cp -p '${targetConfPath}' '${targetConfPath}.koma.bak'; else rm -f '${targetConfPath}.koma.bak'; fi`;

      const prepRes = await api.exec(opNode.id, prepAndBackupCmd, opTarget);
      if (prepRes.exit_code !== 0) {
        toast(`Backup failed — configuration untouched: ${(prepRes.stderr || prepRes.stdout).trim().slice(0, 80)}`);
        return;
      }

      const file = new File([`${generated}\n`], komaDropInName, { type: 'text/plain' });
      await api.uploadFile(opNode.id, targetConfPath, file, opTarget);

      // Roll back drop-in file if EITHER validation OR live reload fails
      const rollbackSnippet = `if [ -f '${targetConfPath}.koma.bak' ]; then mv -f '${targetConfPath}.koma.bak' '${targetConfPath}'; else rm -f '${targetConfPath}'; fi`;
      const validateAndReload =
        engine === 'nginx'
          ? `if (nginx -t 2>&1 && systemctl reload nginx 2>&1); then rm -f '${targetConfPath}.koma.bak'; else ${rollbackSnippet}; exit 1; fi`
          : `if (caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 && (systemctl reload caddy 2>&1 || caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)); then rm -f '${targetConfPath}.koma.bak'; else ${rollbackSnippet}; exit 1; fi`;

      const res = await api.exec(opNode.id, validateAndReload, opTarget);
      if (res.exit_code === 0) {
        await saveRoutesForKey([]);
        toast(`Applied & reloaded ${engine}`);
        await probeEngine(false);
      } else {
        toast(`Apply/reload failed (rolled back): ${(res.stdout || res.stderr).trim().slice(0, 85)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
    } finally {
      setApplying(false);
    }
  };

  const removeLiveManagedRoute = async (target: { host: string; upstream: string }) => {
    if (!node || applying || engine === 'singbox') return;
    const confirmKey = `${sig}:${engine}:${target.host}->${target.upstream}`;
    if (armedRemoveLiveKey !== confirmKey) {
      setArmedRemoveLiveKey(confirmKey);
      window.setTimeout(() => setArmedRemoveLiveKey((cur) => (cur === confirmKey ? null : cur)), 3500);
      return;
    }
    setArmedRemoveLiveKey(null);
    const opNode = node;
    const opTarget = nodeTargetFingerprint(opNode);
    const remaining = existingManagedLiveRoutes.filter(
      (r) => !(r.host === target.host && r.upstream === target.upstream),
    );
    setApplying(true);
    try {
      const backupCmd = `set -e; if [ -f '${targetConfPath}' ]; then cp -p '${targetConfPath}' '${targetConfPath}.koma.bak'; else rm -f '${targetConfPath}.koma.bak'; fi`;
      const prepRes = await api.exec(opNode.id, backupCmd, opTarget);
      if (prepRes.exit_code !== 0) {
        toast(`Backup failed: ${(prepRes.stderr || prepRes.stdout).trim().slice(0, 80)}`);
        return;
      }
      if (remaining.length > 0) {
        const nextText = formatRoutesConfig(remaining, engine);
        const file = new File([`${nextText}\n`], komaDropInName, { type: 'text/plain' });
        await api.uploadFile(opNode.id, targetConfPath, file, opTarget);
      } else {
        await api.exec(opNode.id, `rm -f '${targetConfPath}'`, opTarget);
      }
      const rollbackSnippet = `if [ -f '${targetConfPath}.koma.bak' ]; then mv -f '${targetConfPath}.koma.bak' '${targetConfPath}'; else rm -f '${targetConfPath}'; fi`;
      const validateAndReload =
        engine === 'nginx'
          ? `if (nginx -t 2>&1 && systemctl reload nginx 2>&1); then rm -f '${targetConfPath}.koma.bak'; else ${rollbackSnippet}; exit 1; fi`
          : `if (caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1 && (systemctl reload caddy 2>&1 || caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile 2>&1)); then rm -f '${targetConfPath}.koma.bak'; else ${rollbackSnippet}; exit 1; fi`;
      const res = await api.exec(opNode.id, validateAndReload, opTarget);
      if (res.exit_code === 0) {
        toast(`Removed route ${target.host}`);
        await probeEngine(false);
      } else {
        toast(`Remove failed (rolled back): ${(res.stdout || res.stderr).trim().slice(0, 85)}`);
      }
    } catch (e) {
      toast(`Failed: ${String(e)}`);
    } finally {
      setApplying(false);
    }
  };

  const saveRoute = async () => {
    const cleanHost = host.trim();
    const cleanUp = upstream.trim();
    if (!cleanHost || !cleanUp) return;
    await saveRoutesForKey([...routes, { host: cleanHost, upstream: cleanUp, https }]);
    setRawConfigOpen(true);
    setHost('');
    setAddOpen(false);
  };

  const headerBar = (
    <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
      <div className="flex items-center gap-3 flex-wrap">
        <h1 className="text-lg font-bold tracking-tight">Proxy</h1>
        <div className="inline-flex items-center gap-1 p-1 rounded-lg border hairline surface text-xs">
          {(
            [
              ['caddy', 'Caddy'],
              ['nginx', 'Nginx'],
              ['singbox', 'Sing-box Reality'],
            ] as const
          ).map(([k, lbl]) => (
            <button
              key={k}
              type="button"
              onClick={() => onChangeEngine(k)}
              className={`px-3 py-1 text-xs cursor-pointer ${engine === k ? 'btn-primary' : 'seg-off'}`}
            >
              {lbl}
            </button>
          ))}
        </div>
        {status === 'ready' && ver && (
          <span className="hidden sm:inline mono text-[11px] ink-muted truncate max-w-48" title={ver}>
            {ver}
          </span>
        )}
      </div>

      {status === 'ready' && engine !== 'singbox' ? (
        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={onOpenCerts}
            className="btn-ghost px-3 py-1.5 cursor-pointer"
          >
            Certificates
          </button>
          <button
            type="button"
            onClick={() => setAddOpen(true)}
            className="btn-ghost px-3 py-1.5 inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus size={12} />
            <span>Route</span>
          </button>
          <button
            type="button"
            disabled={applying}
            onClick={applyAndReload}
            className={`${routes.length > 0 ? 'btn-accent' : 'btn-ghost'} px-3 py-1.5 cursor-pointer disabled:opacity-50`}
          >
            {applying ? 'Applying…' : routes.length > 0 ? 'Apply & Reload' : 'Reload'}
          </button>
          <button
            type="button"
            onClick={() => probeEngine(false)}
            title="Refresh from server"
            className="btn-ghost p-1.5 cursor-pointer"
          >
            <RefreshCw size={12} />
          </button>
        </div>
      ) : status === 'ready' && engine === 'singbox' ? (
        <div className="flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => probeEngine(true)}
            className="btn-ghost px-2.5 py-1.5 inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw size={12} />
            <span>Refresh</span>
          </button>
        </div>
      ) : (
        <span className="text-xs ink-muted inline-flex items-center gap-1.5">
          <span className={status === 'loading' ? 'dot-focus' : status === 'error' ? 'dot-danger' : 'dot-off'} />
          {status === 'loading' ? 'Checking…' : status === 'error' ? 'SSH error' : 'Not configured'}
        </span>
      )}
    </div>
  );

  if (!nodeId) {
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-10 text-center text-xs ink-muted">Connect an SSH host first</div>
      </section>
    );
  }

  if (status === 'idle' || status === 'loading') {
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-8 max-w-2xl mx-auto space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-2">
              <span className="skel block h-5 w-32" />
              <span className="skel block h-3.5 w-52" />
            </div>
            <span className="skel h-9 w-36" />
          </div>
          <span className="skel block h-16 w-full rounded-lg" />
        </div>
      </section>
    );
  }

  // ---------- SING-BOX VLESS + REALITY + BBR OVERSEAS TUNNEL MODE ----------
  if (engine === 'singbox') {
    if (status === 'missing' || status === 'unmanaged' || status === 'error' || !realityMeta) {
      return (
        <section className="page-enter space-y-5">
          {headerBar}
          <div className="panel-card p-6 max-w-2xl mx-auto space-y-5 text-xs">
            <div className="flex items-start justify-between gap-4">
              <div className="space-y-1">
                <div className="text-base font-bold flex items-center gap-2">
                  <Globe size={16} className="accent" />
                  <span>Sing-box · VLESS + Reality + TCP BBR</span>
                </div>
                {status === 'error' && <div className="ink-muted">{errMsg}</div>}
              </div>
            </div>

            {status === 'unmanaged' && (
              <div className="p-3.5 rounded-xl bg-accent-soft border border-[var(--accent)] space-y-2.5">
                <div className="font-semibold">
                  Existing Sing-box installation detected ({ver || 'sing-box'} · {remoteRaw || 'installed'})
                </div>
                <div className="ink-soft leading-relaxed">
                  <code className="mono">/etc/sing-box/config.json</code> already exists on <b className="mono">{nodeId}</b> and is not managed by KOMA. Provisioning will back up the existing file to <code className="mono">/etc/sing-box/config.json.koma.bak</code> before replacing it.
                </div>
                <label className="inline-flex items-center gap-2 font-medium cursor-pointer pt-0.5">
                  <input
                    type="checkbox"
                    checked={confirmUnmanagedOverwrite}
                    onChange={(e) => setConfirmUnmanagedOverwrite(e.target.checked)}
                  />
                  <span>Back up existing config.json and replace with KOMA VLESS + Reality profile</span>
                </label>
              </div>
            )}

            {(status === 'missing' || (status === 'unmanaged' && confirmUnmanagedOverwrite)) && (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
                <div>
                  <label className="text-[11px] font-medium ink-muted block mb-1">Listen Port</label>
                  <input
                    value={sbPort}
                    onChange={(e) => setSbPort(e.target.value)}
                    placeholder="443"
                    className="w-full px-3 py-2 mono font-semibold surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="text-[11px] font-medium ink-muted block mb-1">TLS Handshake Camouflage SNI</label>
                  <div className="flex gap-2">
                    <input
                      value={sbSni}
                      onChange={(e) => setSbSni(e.target.value)}
                      className="flex-1 px-3 py-2 mono font-semibold surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {SNI_PRESETS.map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setSbSni(s)}
                        className={`px-2 py-0.5 rounded text-[10px] mono border cursor-pointer ${
                          sbSni === s ? 'strong-border font-bold' : 'hairline ink-muted'
                        }`}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t hairline">
              <button
                type="button"
                onClick={() => probeEngine(true)}
                className="btn-ghost px-3 py-2 cursor-pointer"
              >
                Retry Probe
              </button>
              {(status === 'missing' || status === 'unmanaged') && (
                <button
                  type="button"
                  disabled={installing || (status === 'unmanaged' && !confirmUnmanagedOverwrite)}
                  onClick={() => handleInstall()}
                  className="btn-accent px-4 py-2 cursor-pointer disabled:opacity-45"
                >
                  {installing
                    ? `Provisioning · ${installTask?.elapsedSec ?? 0}s`
                    : status === 'unmanaged'
                      ? 'Back Up & Provision Reality'
                      : 'Provision Reality + BBR'}
                </button>
              )}
            </div>

            {installLog && (
              <pre
                className="rounded-lg p-3.5 mono text-[11px] leading-5 max-h-64 overflow-y-auto whitespace-pre-wrap break-all"
                style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
              >
                {installLog}
              </pre>
            )}
          </div>
        </section>
      );
    }

    const serverHost = node?.host || '';
    const tagLabel = encodeURIComponent(`${nodeId}-reality`);
    const vlessUri = `vless://${realityMeta.uuid}@${serverHost}:${realityMeta.port}?encryption=none&flow=xtls-rprx-vision&security=reality&sni=${realityMeta.sni}&fp=chrome&pbk=${realityMeta.public_key}&sid=${realityMeta.short_id}&type=tcp&headerType=none#${tagLabel}`;

    const clashYaml = [
      `proxies:`,
      `  - name: "${nodeId}-reality"`,
      `    type: vless`,
      `    server: ${serverHost}`,
      `    port: ${realityMeta.port}`,
      `    uuid: ${realityMeta.uuid}`,
      `    network: tcp`,
      `    udp: true`,
      `    tls: true`,
      `    flow: xtls-rprx-vision`,
      `    servername: ${realityMeta.sni}`,
      `    client-fingerprint: chrome`,
      `    reality-opts:`,
      `      public-key: ${realityMeta.public_key}`,
      `      short-id: "${realityMeta.short_id}"`,
    ].join('\n');

    return (
      <section className="page-enter space-y-5">
        {headerBar}

        <div className="panel-card topology-canvas p-6 space-y-5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <span className={realityMeta.running ? 'dot-healthy' : 'dot-danger'} />
              <div>
                <div className="text-sm font-bold flex items-center gap-2">
                  <span>VLESS + xtls-rprx-vision + Reality</span>
                  {realityMeta.bbr && (
                    <span className="px-2 py-0.5 rounded bg-ok-soft text-[10px] mono font-semibold">
                      TCP BBR
                    </span>
                  )}
                </div>
                <div className="mono text-[11px] ink-muted mt-0.5">
                  {serverHost}:{realityMeta.port}  ·  SNI {realityMeta.sni}  ·  ShortID {realityMeta.short_id}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => copyToClipboard(vlessUri, 'vless:// link')}
                className="btn-accent px-3 py-1.5 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Copy size={12} />
                <span>Copy vless:// Link</span>
              </button>
              <button
                type="button"
                onClick={() => copyToClipboard(clashYaml, 'Clash Meta YAML')}
                className="btn-ghost px-3 py-1.5 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Copy size={12} />
                <span>Copy Clash YAML</span>
              </button>
              <button
                type="button"
                disabled={installing}
                onClick={() => {
                  setSbPort(String(realityMeta.port));
                  setSbSni(realityMeta.sni);
                  handleInstall(realityMeta.port, realityMeta.sni);
                }}
                title="Regenerate UUID, Reality x25519 keys & ShortID"
                className="btn-ghost px-2.5 py-1.5 inline-flex items-center gap-1 cursor-pointer"
              >
                <KeyRound size={12} />
                <span>{installing ? 'Rotating…' : 'Rotate Keys'}</span>
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3.5 rounded-xl surface border hairline space-y-1.5">
              <div className="text-[11px] font-medium ink-muted flex items-center gap-1.5">
                <ShieldCheck size={12} className="text-ok" />
                <span>Shadowrocket / v2rayNG / NekoBox / Hiddify URI</span>
              </div>
              <div className="mono text-[11px] break-all select-all p-2 rounded surface-alt border hairline">
                {vlessUri}
              </div>
            </div>

            <div className="p-3.5 rounded-xl surface border hairline space-y-1.5">
              <div className="text-[11px] font-medium ink-muted">Clash Verge Rev / Mihomo / Stash Snippet</div>
              <pre className="mono text-[10.5px] leading-4 select-all p-2 rounded surface-alt border hairline overflow-x-auto">
                {clashYaml}
              </pre>
            </div>
          </div>
        </div>
      </section>
    );
  }

  // ---------- CADDY / NGINX MISSING OR ERROR ----------
  if (status === 'missing' || status === 'error') {
    const label = engine === 'caddy' ? 'Caddy' : 'Nginx';
    return (
      <section className="page-enter space-y-5">
        {headerBar}
        <div className="panel-card p-8 max-w-2xl mx-auto space-y-5">
          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-base font-bold">{label}</div>
              <div className="text-xs ink-muted mt-1">
                {status === 'missing' ? `Not installed on ${nodeId}` : errMsg}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => probeEngine(true)}
                className="btn-ghost px-3 py-2 text-xs cursor-pointer"
              >
                Retry
              </button>
              {status === 'missing' && (
                <button
                  type="button"
                  disabled={installing}
                  onClick={() => handleInstall()}
                  className="btn-accent w-40 py-2 text-center text-xs cursor-pointer disabled:opacity-80"
                >
                  {installing ? `Installing · ${installTask?.elapsedSec ?? 0}s` : `Install ${label}`}
                </button>
              )}
            </div>
          </div>
          {status === 'missing' && !installLog && (
            <div
              className="rounded-lg p-3.5 min-h-[58px] flex items-center mono text-xs break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <span>
                <span style={{ color: 'var(--accent)', fontWeight: 700 }}>$ </span>
                {INSTALL_CMDS[engine]}
              </span>
            </div>
          )}
          {installLog && (
            <pre
              className="rounded-lg p-3.5 mono text-[11px] leading-5 max-h-64 overflow-y-auto whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {installLog}
            </pre>
          )}
        </div>
      </section>
    );
  }

  // ---------- CADDY / NGINX VISUAL CONNECTION TOPOLOGY ----------
  return (
    <section className="page-enter space-y-5">
      {headerBar}

      {/* Visual Domain -> Proxy -> Upstream Connection Rows */}
      <div className="panel-card divide-y divide-[var(--line)] text-xs">
        {liveRoutes.length === 0 && routes.length === 0 ? (
          <div className="py-10 px-6 text-center space-y-2">
            <div className="font-medium">No active reverse proxy routes</div>
            <div className="ink-muted">
              Click <b>+ Route</b> to map a domain to a local container port, or deploy via <b>Release</b>.
            </div>
          </div>
        ) : (
          <>
            {liveRoutes.map((r) => {
              const canRemoveLive = !r.managedByRelease && r.sourceFile === komaDropInName;
              const confirmKey = `${sig}:${engine}:${r.host}->${r.upstream}`;
              const isArmed = armedRemoveLiveKey === confirmKey;
              return (
                <div
                  key={`live-${r.host}-${r.upstream}`}
                  className="px-4 py-3 flex items-center justify-between gap-3 group hover:bg-[var(--surface-alt)]"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1 mono">
                    <span className="inline-flex items-center gap-1.5 font-semibold truncate">
                      {r.https ? (
                        <Lock size={12} className="text-ok shrink-0" />
                      ) : (
                        <Globe size={12} className="ink-muted shrink-0" />
                      )}
                      <span>{r.host}</span>
                    </span>
                    <ArrowRight size={13} className="ink-muted shrink-0" />
                    <span className="px-2 py-0.5 rounded surface-alt border hairline text-[11px] capitalize shrink-0">
                      {engine}
                    </span>
                    <ArrowRight size={13} className="ink-muted shrink-0" />
                    <span className="ink-soft truncate">{r.upstream}</span>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <span className="hidden sm:inline mono text-[11px] ink-muted">{r.sourceFile}</span>
                    <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded bg-ok-soft text-[11px] font-medium">
                      <span className="dot-healthy" />
                      <span>{r.managedByRelease ? 'Release · Live' : 'Live'}</span>
                    </span>
                    {canRemoveLive && (
                      <button
                        type="button"
                        disabled={applying}
                        onClick={() => removeLiveManagedRoute(r)}
                        className={`btn-ghost px-2 py-0.5 text-[11px] text-danger cursor-pointer transition-opacity ${
                          isArmed ? 'opacity-100 font-semibold' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                        }`}
                      >
                        {isArmed ? 'Confirm?' : 'Remove'}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}

            {routes
              .map((r, idx) => ({ r, idx }))
              .filter(({ r }) => !liveRoutes.some((lr) => lr.host === r.host && lr.upstream === r.upstream))
              .map(({ r, idx }) => (
                <div
                  key={`staged-${r.host}-${idx}`}
                  className="px-4 py-3 flex items-center justify-between gap-3 group hover:bg-[var(--surface-alt)]"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1 mono">
                    <span className="inline-flex items-center gap-1.5 font-semibold truncate">
                      {r.https && engine === 'caddy' ? (
                        <Lock size={12} className="text-ok shrink-0" />
                      ) : (
                        <Globe size={12} className="ink-muted shrink-0" />
                      )}
                      <span>{r.host}</span>
                    </span>
                    <ArrowRight size={13} className="ink-muted shrink-0" />
                    <span className="px-2 py-0.5 rounded surface-alt border hairline text-[11px] capitalize shrink-0">
                      {engine}
                    </span>
                    <ArrowRight size={13} className="ink-muted shrink-0" />
                    <span className="ink-soft truncate">{r.upstream}</span>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    {!stagedHostSet.has(`${r.host}->${r.upstream}`) ? null : (
                      <span className="px-2 py-0.5 rounded surface-alt border hairline text-[11px] ink-muted">
                        Staged
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => saveRoutesForKey(routes.filter((_, i) => i !== idx))}
                      className="btn-ghost px-2 py-0.5 text-[11px] text-danger opacity-0 group-hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
          </>
        )}
      </div>

      {/* Collapsible Server Configuration Drawer */}
      <div className="panel-card overflow-hidden text-xs">
        <div className="px-4 py-2.5 flex items-center justify-between surface-alt">
          <button
            type="button"
            onClick={() => setRawConfigOpen((v) => !v)}
            className="inline-flex items-center gap-2 font-medium cursor-pointer"
          >
            <Terminal size={12} className="ink-muted" />
            <span className="mono text-[11px]">
              {routes.length > 0 ? `Staged → ${targetConfPath}` : liveConfigLabel}
            </span>
          </button>
          <div className="flex items-center gap-3">
            {routes.length > 0 && (
              <button
                type="button"
                onClick={() => saveRoutesForKey([])}
                className="text-[11px] ink-muted hover:ink cursor-pointer"
              >
                Discard staged
              </button>
            )}
            <button
              type="button"
              onClick={() => setRawConfigOpen((v) => !v)}
              className="text-[11px] ink-muted hover:ink cursor-pointer"
            >
              {rawConfigOpen ? 'Hide' : 'Inspect config'}
            </button>
          </div>
        </div>
        <div className="koma-collapse" data-open={rawConfigOpen}>
          <div className="koma-collapse-inner">
            <pre
              className="p-4 h-56 mono text-xs leading-6 border-t hairline overflow-y-auto whitespace-pre-wrap break-all"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {previewText}
            </pre>
          </div>
        </div>
      </div>

      <Modal open={addOpen} title="New Reverse Proxy Route" compact onClose={() => setAddOpen(false)}>
        <div className="space-y-4 text-xs">
          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">Domain</label>
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="api.example.com"
              className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">Target Upstream</label>
            <input
              value={upstream}
              onChange={(e) => setUpstream(e.target.value)}
              className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          {engine === 'caddy' && (
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={https} onChange={(e) => setHttps(e.target.checked)} />
              <span className="font-medium">Automatic HTTPS (Let&apos;s Encrypt / ZeroSSL)</span>
            </label>
          )}
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setAddOpen(false)}
              className="btn-ghost px-3 py-1.5 cursor-pointer"
            >
              Cancel
            </button>
            <button type="button" onClick={saveRoute} className="btn-accent px-4 py-1.5 cursor-pointer">
              Add Route
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
