import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';

interface CertsModalProps {
  open: boolean;
  nodeId: string;
  engine: 'caddy' | 'nginx';
  onClose: () => void;
  toast: (msg: string) => void;
}

export function CertsModal({ open, nodeId, engine, onClose, toast }: CertsModalProps) {
  const [tab, setTab] = useState<'list' | 'dns'>('list');
  const [provider, setProvider] = useState<'cloudflare' | 'aliyun' | 'dnspod' | 'route53'>('cloudflare');
  const [dnsStore, setDnsStore] = useState<Record<string, { key: string; sec: string }>>({});
  const [showSec, setShowSec] = useState(false);
  const [certOut, setCertOut] = useState('');
  const [renewActive, setRenewActive] = useState<boolean | null>(null);
  const [renewLabel, setRenewLabel] = useState('CHECKING...');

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
      toast(`DNS API SAVED // ${provider.toUpperCase()}`);
    } catch {
      toast('ERR // SAVE FAILED');
    }
  };

  const scanCerts = async () => {
    if (!nodeId) return;
    setCertOut('Scanning certificates & renewal timers on node...');
    setRenewActive(null);
    setRenewLabel('PROBING...');

    const cmd =
      engine === 'caddy'
        ? `if systemctl is-active --quiet caddy 2>/dev/null; then echo "RENEW:ACTIVE:CADDY NATIVE ACME"; else echo "RENEW:OFF:CADDY INACTIVE"; fi; for c in $(find /var/lib/caddy/.local/share/caddy/certificates -name "*.crt" 2>/dev/null); do exp=$(openssl x509 -enddate -noout -in "$c" 2>/dev/null | cut -d= -f2); echo "$c  [expires: $exp]"; done`
        : `if systemctl is-active --quiet certbot.timer 2>/dev/null; then echo "RENEW:ACTIVE:CERTBOT.TIMER"; elif crontab -l 2>/dev/null | grep -q "acme.sh"; then echo "RENEW:ACTIVE:ACME.SH CRON"; else echo "RENEW:OFF:NO RENEW TIMER"; fi; for c in $(find /etc/letsencrypt/live /root/.acme.sh -name "fullchain.pem" -o -name "*.cer" 2>/dev/null); do exp=$(openssl x509 -enddate -noout -in "$c" 2>/dev/null | cut -d= -f2); echo "$c  [expires: $exp]"; done`;

    try {
      const res = await api.exec(nodeId, cmd);
      const lines = (res.stdout || '').split('\n').filter(Boolean);
      const first = lines[0] || '';
      if (first.startsWith('RENEW:ACTIVE:')) {
        setRenewActive(true);
        setRenewLabel(first.slice('RENEW:ACTIVE:'.length));
      } else if (first.startsWith('RENEW:OFF:')) {
        setRenewActive(false);
        setRenewLabel(first.slice('RENEW:OFF:'.length));
      } else {
        setRenewActive(false);
        setRenewLabel('UNKNOWN');
      }
      const certs = lines.slice(1);
      setCertOut(certs.length > 0 ? certs.join('\n') : 'NO CERTIFICATES FOUND ON NODE');
    } catch (e) {
      setRenewActive(false);
      setRenewLabel('SSH ERROR');
      setCertOut(String(e));
    }
  };

  useEffect(() => {
    if (open && nodeId && tab === 'list') scanCerts();
  }, [open, nodeId, engine, tab]);

  return (
    <Modal open={open} title="PROXY // CERTS" onClose={onClose}>
      <div className="flex flex-col flex-1 min-h-0 gap-3.5 mono text-xs">
        <div className="shrink-0 inline-flex items-center gap-1 p-1 rounded-lg border hairline surface-alt self-start">
          <button
            type="button"
            onClick={() => setTab('list')}
            className={`${tab === 'list' ? 'btn-primary' : 'seg-off'} w-32 py-1 text-center text-[11px] cursor-pointer`}
          >
            CERTIFICATES
          </button>
          <button
            type="button"
            onClick={() => setTab('dns')}
            className={`${tab === 'dns' ? 'btn-primary' : 'seg-off'} w-32 py-1 text-center text-[11px] cursor-pointer`}
          >
            DNS API
          </button>
        </div>

        {tab === 'list' ? (
          <div className="sub-anim flex flex-col flex-1 min-h-0 gap-3">
            <div className="shrink-0 p-3 rounded-xl surface-alt border hairline flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className={renewActive ? 'dot-live' : 'dot-off'} />
                <span className="font-extrabold">AUTO RENEW</span>
                <span
                  className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${
                    renewActive ? 'bg-accent-soft' : 'border hairline ink-muted'
                  }`}
                >
                  {nodeId ? renewLabel : 'NO NODE'}
                </span>
              </div>
              <button
                type="button"
                onClick={scanCerts}
                className="btn-ghost w-20 py-1 text-center text-[10px] cursor-pointer"
              >
                SCAN
              </button>
            </div>
            <pre
              className="flex-1 min-h-0 p-3.5 rounded-xl border hairline overflow-y-auto text-[11px] leading-5 whitespace-pre-wrap"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              {nodeId ? certOut : 'SELECT AN SSH NODE TO INSPECT CERTIFICATES'}
            </pre>
          </div>
        ) : (
          <div className="sub-anim space-y-3">
            <div className="grid grid-cols-4 gap-1.5">
              {(
                [
                  ['cloudflare', 'CLOUDFLARE'],
                  ['aliyun', 'ALIYUN DNS'],
                  ['dnspod', 'DNSPOD'],
                  ['route53', 'ROUTE53'],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setProvider(k)}
                  className={`${provider === k ? 'btn-primary' : 'btn-ghost'} w-full py-1.5 text-center text-[10px] cursor-pointer`}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <div className="p-4 rounded-xl surface-alt border hairline space-y-3">
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">API KEY / TOKEN</label>
                <input
                  value={apiKey}
                  onChange={(e) => setField('key', e.target.value)}
                  placeholder="Stored locally for DNS-01 acme.sh / caddy workflows"
                  className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div>
                <label className="text-[10px] font-bold ink-muted block mb-1">SECRET / ZONE ID</label>
                <div className="flex gap-2">
                  <input
                    type={showSec ? 'text' : 'password'}
                    value={apiSec}
                    onChange={(e) => setField('sec', e.target.value)}
                    className="flex-1 px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <button
                    type="button"
                    onClick={() => setShowSec((v) => !v)}
                    className="btn-ghost w-16 py-2 text-center text-[10px] cursor-pointer"
                  >
                    {showSec ? 'HIDE' : 'SHOW'}
                  </button>
                </div>
              </div>
              <div className="flex justify-end pt-2 border-t hairline">
                <button
                  type="button"
                  onClick={saveDns}
                  className="btn-accent w-28 py-1.5 text-center text-[10px] cursor-pointer"
                >
                  SAVE
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
}
