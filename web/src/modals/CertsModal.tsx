import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { TermSkeleton } from '../components/TermSkeleton';
import { nodeSignature, type NodeItem } from '../types/koma';

interface CertsModalProps {
  open: boolean;
  node: NodeItem | null;
  engine: 'caddy' | 'nginx';
  onClose: () => void;
  toast: (msg: string) => void;
}

interface CertScanCacheEntry {
  renewActive: boolean;
  renewLabel: string;
  certOut: string;
}

const certScanCache = new Map<string, CertScanCacheEntry>();

export function CertsModal({ open, node, engine, onClose, toast }: CertsModalProps) {
  const nodeId = node?.id || '';
  const sig = nodeSignature(node);
  const cacheKey = `${sig}:${engine}`;
  const cached = sig ? certScanCache.get(cacheKey) : undefined;

  const [tab, setTab] = useState<'list' | 'dns'>('list');
  const [provider, setProvider] = useState<'cloudflare' | 'aliyun' | 'dnspod' | 'route53'>('cloudflare');
  const [dnsStore, setDnsStore] = useState<Record<string, { key: string; sec: string }>>({});
  const [showSec, setShowSec] = useState(false);
  const [boundKey, setBoundKey] = useState(cacheKey);
  const [scanning, setScanning] = useState(false);
  const [certOut, setCertOut] = useState<string | null>(cached?.certOut ?? null);
  const [renewActive, setRenewActive] = useState<boolean | null>(cached?.renewActive ?? null);
  const [renewLabel, setRenewLabel] = useState(cached?.renewLabel ?? '');

  if (boundKey !== cacheKey) {
    setBoundKey(cacheKey);
    setCertOut(cached?.certOut ?? null);
    setRenewActive(cached?.renewActive ?? null);
    setRenewLabel(cached?.renewLabel ?? '');
  }

  const apiKey = dnsStore[provider]?.key ?? '';
  const apiSec = dnsStore[provider]?.sec ?? '';

  useEffect(() => {
    if (!open) return;
    api
      .getState<Record<string, { key: string; sec: string }>>('certs_dns')
      .then((res) => {
        if (res.exists && res.value) setDnsStore(res.value);
      })
      .catch(() => {});
  }, [open]);

  const setField = (field: 'key' | 'sec', val: string) => {
    setDnsStore((prev) => ({
      ...prev,
      [provider]: { key: prev[provider]?.key ?? '', sec: prev[provider]?.sec ?? '', [field]: val },
    }));
  };

  const saveDns = async () => {
    try {
      await api.setState('certs_dns', dnsStore);
      toast(`Saved DNS credentials (${provider})`);
    } catch {
      toast('Failed to save DNS credentials');
    }
  };

  const activeKeyRef = useRef(cacheKey);
  activeKeyRef.current = cacheKey;

  const scanCerts = async (forceSkeleton = false) => {
    if (!nodeId || !sig) return;
    const reqNodeId = nodeId;
    const reqKey = `${sig}:${engine}`;
    const hit = certScanCache.get(reqKey);
    if (hit && !forceSkeleton) {
      setRenewActive(hit.renewActive);
      setRenewLabel(hit.renewLabel);
      setCertOut(hit.certOut);
    } else {
      setScanning(true);
      setCertOut(null);
      setRenewActive(null);
      setRenewLabel('');
    }

    const cmd =
      engine === 'caddy'
        ? `if systemctl is-active --quiet caddy 2>/dev/null; then echo "RENEW:ACTIVE:Caddy Native ACME"; else echo "RENEW:OFF:Caddy Inactive"; fi; for c in $(find /var/lib/caddy/.local/share/caddy/certificates -name "*.crt" 2>/dev/null); do exp=$(openssl x509 -enddate -noout -in "$c" 2>/dev/null | cut -d= -f2); echo "$c  [expires: $exp]"; done`
        : `if systemctl is-active --quiet certbot.timer 2>/dev/null; then echo "RENEW:ACTIVE:certbot.timer"; elif crontab -l 2>/dev/null | grep -q "acme.sh"; then echo "RENEW:ACTIVE:acme.sh cron"; else echo "RENEW:OFF:No renew timer"; fi; for c in $(find /etc/letsencrypt/live /root/.acme.sh -name "fullchain.pem" -o -name "*.cer" 2>/dev/null); do exp=$(openssl x509 -enddate -noout -in "$c" 2>/dev/null | cut -d= -f2); echo "$c  [expires: $exp]"; done`;

    try {
      const res = await api.exec(reqNodeId, cmd);
      const lines = (res.stdout || '').split('\n').filter(Boolean);
      const first = lines[0] || '';
      let active = false;
      let label = 'Unknown';
      if (first.startsWith('RENEW:ACTIVE:')) {
        active = true;
        label = first.slice('RENEW:ACTIVE:'.length);
      } else if (first.startsWith('RENEW:OFF:')) {
        active = false;
        label = first.slice('RENEW:OFF:'.length);
      }
      const certs = lines.slice(1);
      const out = certs.length > 0 ? certs.join('\n') : 'No certificates found on host.';
      certScanCache.set(reqKey, { renewActive: active, renewLabel: label, certOut: out });
      if (activeKeyRef.current !== reqKey) return;
      setRenewActive(active);
      setRenewLabel(label);
      setCertOut(out);
    } catch (e) {
      if (activeKeyRef.current !== reqKey) return;
      setRenewActive(false);
      setRenewLabel('SSH error');
      setCertOut(String(e));
    } finally {
      if (activeKeyRef.current === reqKey) setScanning(false);
    }
  };

  useEffect(() => {
    if (open && sig && tab === 'list') scanCerts(false);
  }, [open, sig, engine, tab]);

  return (
    <Modal open={open} title="Certificates & DNS" onClose={onClose}>
      <div className="flex flex-col flex-1 min-h-0 gap-3.5 text-xs">
        <div className="shrink-0 inline-flex items-center gap-1 p-1 rounded-lg border hairline surface-alt self-start">
          <button
            type="button"
            onClick={() => setTab('list')}
            className={`${tab === 'list' ? 'btn-primary' : 'seg-off'} w-32 py-1 text-center text-xs cursor-pointer`}
          >
            Certificates
          </button>
          <button
            type="button"
            onClick={() => setTab('dns')}
            className={`${tab === 'dns' ? 'btn-primary' : 'seg-off'} w-32 py-1 text-center text-xs cursor-pointer`}
          >
            DNS API
          </button>
        </div>

        {tab === 'list' ? (
          <div className="flex flex-col flex-1 min-h-0 gap-3">
            <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className={renewActive ? 'dot-healthy' : 'dot-off'} />
                <span className="font-semibold">Auto Renewal</span>
                {nodeId && (scanning || certOut === null) ? (
                  <span className="skel h-4 w-28" />
                ) : (
                  <span
                    className={`mono text-[11px] font-medium px-2 py-0.5 rounded ${
                      renewActive ? 'bg-ok-soft' : 'border hairline ink-muted'
                    }`}
                  >
                    {nodeId ? renewLabel : 'No host'}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => scanCerts(true)}
                className="btn-ghost w-20 py-1 text-center text-xs cursor-pointer"
              >
                Rescan
              </button>
            </div>
            {nodeId && (scanning || certOut === null) ? (
              <TermSkeleton lines={6} className="flex-1 min-h-0 p-4 rounded-xl border hairline" />
            ) : (
              <pre
                className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto mono text-[11px] leading-5 whitespace-pre-wrap"
                style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
              >
                {nodeId ? certOut : 'Connect an SSH host to inspect certificates.'}
              </pre>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-4 gap-1.5">
              {(
                [
                  ['cloudflare', 'Cloudflare'],
                  ['aliyun', 'Aliyun DNS'],
                  ['dnspod', 'DNSPod'],
                  ['route53', 'Route53'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setProvider(k)}
                  className={`${provider === k ? 'btn-primary' : 'btn-ghost'} w-full py-1.5 text-center text-xs cursor-pointer`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="p-4 rounded-xl surface-alt border hairline space-y-3">
              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">API Key / Token</label>
                <input
                  value={apiKey}
                  onChange={(e) => setField('key', e.target.value)}
                  placeholder="Stored locally for DNS-01 workflows"
                  className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="text-[11px] font-medium ink-muted block mb-1">Secret / Zone ID</label>
                <div className="flex gap-2">
                  <input
                    type={showSec ? 'text' : 'password'}
                    value={apiSec}
                    onChange={(e) => setField('sec', e.target.value)}
                    className="flex-1 px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSec((v) => !v)}
                    className="btn-ghost w-16 py-2 text-center text-xs cursor-pointer"
                  >
                    {showSec ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>
              <div className="flex justify-end pt-2 border-t hairline">
                <button
                  type="button"
                  onClick={saveDns}
                  className="btn-accent w-28 py-1.5 text-center text-xs cursor-pointer"
                >
                  Save
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
