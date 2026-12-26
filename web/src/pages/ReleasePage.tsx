import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api } from '../api/client';
import { startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { PortalDropdown } from '../components/PortalDropdown';
import type { NodeItem } from '../types/koma';

interface EnvVar {
  k: string;
  v: string;
  secret: boolean;
}

interface EnvCfg {
  name: string;
  domain: string;
  bluePort: number;
  greenPort: number;
  activeSlot: 'blue' | 'green' | null;
  deployedImage: string;
  vars: EnvVar[];
}

interface ProjectCfg {
  id: string;
  targetNodeId: string;
  image: string;
  containerPort: number;
  envs: EnvCfg[];
}

interface ReleasePageProps {
  nodes: NodeItem[];
  currentNodeId: string;
  toast: (msg: string) => void;
}

let releaseMapCache: Record<string, ProjectCfg> | null = null;

function normalizeLoaded(val: unknown): Record<string, ProjectCfg> {
  if (!val) return {};
  if (Array.isArray(val)) {
    const out: Record<string, ProjectCfg> = {};
    for (const item of val) {
      if (item && typeof item === 'object' && 'id' in item) {
        const p = item as Partial<ProjectCfg> & { id: string; repo?: string };
        out[p.id] = {
          id: p.id,
          targetNodeId: p.targetNodeId || '',
          image: p.image || 'nginx:1.27-alpine',
          containerPort: p.containerPort || 80,
          envs: (p.envs || []).map((e) => ({
            ...e,
            activeSlot: e.deployedImage ? e.activeSlot : null,
            deployedImage: e.deployedImage || '',
            vars: e.vars || [],
          })),
        };
      }
    }
    return out;
  }
  if (typeof val === 'object') {
    return val as Record<string, ProjectCfg>;
  }
  return {};
}

export function ReleasePage({ nodes, currentNodeId, toast }: ReleasePageProps) {
  const [projMap, setProjMap] = useState<Record<string, ProjectCfg>>(releaseMapCache ?? {});
  const projects = Object.values(projMap);
  const [projId, setProjId] = useState(projects[0]?.id ?? '');
  const [envName, setEnvName] = useState(projects[0]?.envs[0]?.name ?? '');
  const [projDrop, setProjDrop] = useState(false);
  const [envDrop, setEnvDrop] = useState(false);
  const projBtnRef = useRef<HTMLButtonElement>(null);
  const envBtnRef = useRef<HTMLButtonElement>(null);

  const [addProjOpen, setAddProjOpen] = useState(false);
  const [newProjId, setNewProjId] = useState('');
  const [newProjImage, setNewProjImage] = useState('nginx:1.27-alpine');
  const [newProjCPort, setNewProjCPort] = useState('80');

  const [addEnvOpen, setAddEnvOpen] = useState(false);
  const [newEnvName, setNewEnvName] = useState('pre');
  const [newEnvDom, setNewEnvDom] = useState('');
  const [newEnvPort, setNewEnvPort] = useState('18080');

  const [newVarK, setNewVarK] = useState('');
  const [newVarV, setNewVarV] = useState('');
  const [newVarSec, setNewVarSec] = useState(false);

  const [releaseTag, setReleaseTag] = useState('');

  const syncProjects = () => {
    api
      .getState<unknown>('release_projects')
      .then((res) => {
        if (res.exists && res.value) {
          const map = normalizeLoaded(res.value);
          releaseMapCache = map;
          setProjMap(map);
          const list = Object.values(map);
          if (list.length > 0) {
            setProjId((cur) => (cur && map[cur] ? cur : list[0].id));
            setEnvName((cur) => cur || list[0].envs[0]?.name || '');
          }
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    syncProjects();
    const onFocus = () => syncProjects();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, []);

  const saveProject = async (proj: ProjectCfg) => {
    const res = await api.patchState<Record<string, ProjectCfg>>('release_projects', proj.id, proj);
    const map = normalizeLoaded(res.value);
    releaseMapCache = map;
    setProjMap(map);
  };

  const deleteProject = async (id: string) => {
    const res = await api.patchState<Record<string, ProjectCfg>>('release_projects', id, null);
    const map = normalizeLoaded(res.value);
    releaseMapCache = map;
    setProjMap(map);
    const rem = Object.values(map);
    setProjId(rem[0]?.id || '');
    setEnvName(rem[0]?.envs[0]?.name || '');
    toast(`DELETED PROJECT // ${id}`);
  };

  const curProj = (projId && projMap[projId]) || projects[0] || null;
  const curEnv = curProj?.envs.find((e) => e.name === envName) || curProj?.envs[0] || null;
  const effectiveNodeId = curProj?.targetNodeId || currentNodeId;
  const targetNode = nodes.find((n) => n.id === effectiveNodeId) || null;
  const releaseTaskKey = `release:${curProj?.id || '_'}:${curEnv?.name || '_'}`;
  const releaseTask = useTask(releaseTaskKey);
  const releasing = Boolean(releaseTask?.running);
  const releaseLog = releaseTask?.log || '';

  const createProject = async () => {
    const clean = newProjId.trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!clean) {
      toast('ERR // VALID PROJECT NAME REQUIRED');
      return;
    }
    if (projMap[clean]) {
      toast(`ERR // PROJECT '${clean}' ALREADY EXISTS`);
      return;
    }
    const p: ProjectCfg = {
      id: clean,
      targetNodeId: currentNodeId,
      image: newProjImage.trim() || 'nginx:1.27-alpine',
      containerPort: parseInt(newProjCPort, 10) || 80,
      envs: [
        {
          name: 'prod',
          domain: `${clean}.example.com`,
          bluePort: 18080,
          greenPort: 18081,
          activeSlot: null,
          deployedImage: '',
          vars: [{ k: 'APP_ENV', v: 'prod', secret: false }],
        },
      ],
    };
    try {
      await saveProject(p);
      setProjId(p.id);
      setEnvName('prod');
      setReleaseTag(p.image);
      setNewProjId('');
      setAddProjOpen(false);
      toast(`CREATED PROJECT // ${p.id}`);
    } catch {
      toast('ERR // SAVE PROJECT FAILED');
    }
  };

  const createEnv = async () => {
    if (!curProj) return;
    const clean = newEnvName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!clean) return;
    if (curProj.envs.some((e) => e.name === clean)) {
      toast(`ERR // ENV '${clean.toUpperCase()}' ALREADY EXISTS`);
      return;
    }
    const p1 = parseInt(newEnvPort, 10) || 18080;
    const nextEnv: EnvCfg = {
      name: clean,
      domain: newEnvDom.trim() || `${clean}-${curProj.id}.example.com`,
      bluePort: p1,
      greenPort: p1 + 1,
      activeSlot: null,
      deployedImage: '',
      vars: [{ k: 'APP_ENV', v: clean, secret: false }],
    };
    try {
      await saveProject({ ...curProj, envs: [...curProj.envs, nextEnv] });
      setEnvName(clean);
      setAddEnvOpen(false);
      toast(`ADDED ENV // ${clean.toUpperCase()}`);
    } catch {
      toast('ERR // SAVE ENV FAILED');
    }
  };

  const addEnvVar = async () => {
    if (!curProj || !curEnv) return;
    const k = newVarK.trim().replace(/[^a-zA-Z0-9_]/g, '');
    if (!k) return;
    const nextVars = [...curEnv.vars.filter((x) => x.k !== k), { k, v: newVarV, secret: newVarSec }];
    const nextProj = {
      ...curProj,
      envs: curProj.envs.map((e) => (e.name === curEnv.name ? { ...e, vars: nextVars } : e)),
    };
    await saveProject(nextProj);
    setNewVarK('');
    setNewVarV('');
    setNewVarSec(false);
  };

  const removeEnvVar = async (key: string) => {
    if (!curProj || !curEnv) return;
    const nextProj = {
      ...curProj,
      envs: curProj.envs.map((e) =>
        e.name === curEnv.name ? { ...e, vars: e.vars.filter((v) => v.k !== key) } : e,
      ),
    };
    await saveProject(nextProj);
  };

  // Real 4-step SSH Blue-Green deployment: launch standby container -> TCP/HTTP healthcheck -> switch proxy -> drain old
  const deployToSlot = async (targetSlot: 'blue' | 'green') => {
    if (!curProj || !curEnv || releasing) return;
    if (!targetNode) {
      toast('ERR // SELECT OR ASSIGN A LIVE SSH NODE BEFORE RELEASING');
      return;
    }
    const img = (releaseTag.trim() || curProj.image).replace(/'/g, '');
    const targetPort = targetSlot === 'blue' ? curEnv.bluePort : curEnv.greenPort;
    const oldSlot = targetSlot === 'blue' ? 'green' : 'blue';
    const newContainer = `${curProj.id}-${curEnv.name}-${targetSlot}`;
    const oldContainer = `${curProj.id}-${curEnv.name}-${oldSlot}`;
    const envFlags = curEnv.vars
      .map((v) => `-e '${v.k}=${v.v.replace(/'/g, `'\\''`)}'`)
      .join(' ');

    const script = [
      'set -e',
      'RT=$(command -v podman >/dev/null 2>&1 && echo podman || (command -v docker >/dev/null 2>&1 && echo docker || echo ""))',
      'if [ -z "$RT" ]; then echo "ERR: neither podman nor docker is installed on node" >&2; exit 12; fi',
      `echo "[1/4] Provisioning ${newContainer} ($RT) on 127.0.0.1:${targetPort}->:${curProj.containerPort}..."`,
      `$RT rm -f '${newContainer}' >/dev/null 2>&1 || true`,
      `$RT run -d --restart=always --name '${newContainer}' ${envFlags} -p 127.0.0.1:${targetPort}:${curProj.containerPort} '${img}'`,
      'echo "[2/4] Verifying container healthcheck on 127.0.0.1:' + targetPort + '..."',
      'OK=0',
      `for i in 1 2 3 4 5 6; do sleep 1; if curl -sSI --max-time 2 "http://127.0.0.1:${targetPort}" >/dev/null 2>&1 || ss -tlnH | grep -q ":${targetPort}\\b"; then OK=1; break; fi; done`,
      `if [ "$OK" -ne 1 ]; then echo "Healthcheck failed on :${targetPort}" >&2; $RT logs --tail 25 '${newContainer}' >&2 || true; exit 13; fi`,
      'echo "[3/4] Updating reverse proxy upstream (if Caddy/Nginx active)..."',
      `if command -v nginx >/dev/null 2>&1 && [ -d /etc/nginx/conf.d ]; then printf 'server { listen 80; server_name %s; location / { proxy_pass http://127.0.0.1:%d; proxy_set_header Host $host; } }\\n' '${curEnv.domain.replace(/'/g, '')}' ${targetPort} > '/etc/nginx/conf.d/koma-${curProj.id}-${curEnv.name}.conf' && nginx -t && systemctl reload nginx || true; fi`,
      `echo "[4/4] Draining standby container ${oldContainer}..."`,
      `$RT stop '${oldContainer}' >/dev/null 2>&1 || true`,
      `echo "SUCCESS: ${curEnv.domain} -> 100% ${targetSlot.toUpperCase()} (:${targetPort})"`,
    ].join('\n');

    const projSnapshot = curProj;
    const envSnapshot = curEnv;
    const nodeSnapshot = targetNode;
    await startStreamingTask({
      key: releaseTaskKey,
      tab: 'release',
      label: `RELEASE ${projSnapshot.id}/${envSnapshot.name}`,
      nodeId: nodeSnapshot.id,
      command: script,
      headerLine: `$ ssh ${nodeSnapshot.user}@${nodeSnapshot.host} (blue-green release -> ${targetSlot.toUpperCase()})\n`,
      onFinish: async (res) => {
        if (res.exit_code === 0) {
          const nextProj: ProjectCfg = {
            ...projSnapshot,
            targetNodeId: nodeSnapshot.id,
            image: img,
            envs: projSnapshot.envs.map((e) =>
              e.name === envSnapshot.name ? { ...e, activeSlot: targetSlot, deployedImage: img } : e,
            ),
          };
          await saveProject(nextProj);
          toast(`RELEASE LIVE // ${targetSlot.toUpperCase()} :${targetPort}`);
        } else {
          toast('ERR // RELEASE FAILED — TRAFFIC UNCHANGED');
        }
      },
    });
  };

  return (
    <section className="page-enter space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b-2 strong-border pb-3 min-h-[52px]">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-xl font-extrabold tracking-tight uppercase">RELEASE</h1>
          <button
            ref={projBtnRef}
            type="button"
            onClick={() => setProjDrop((v) => !v)}
            className="w-56 flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg border strong-border surface hover:bg-[var(--surface-alt)] cursor-pointer transition-colors"
          >
            <span className="flex items-center gap-2 min-w-0">
              <span className="mono text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-accent-soft shrink-0">
                PROJECT
              </span>
              <span className="mono text-sm font-extrabold truncate">{curProj ? curProj.id : 'NONE'}</span>
            </span>
            <ChevronDown size={14} className="ink-soft shrink-0" />
          </button>

          <PortalDropdown open={projDrop} onClose={() => setProjDrop(false)} triggerRef={projBtnRef} minWidth={240}>
            {projects.length === 0 ? (
              <div className="px-3 py-3 text-center mono text-[11px] ink-muted">NO PROJECTS</div>
            ) : (
              projects.map((p) => (
                <div
                  key={p.id}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between mono text-xs hover:bg-[var(--surface-alt)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setProjId(p.id);
                      setEnvName(p.envs[0]?.name || '');
                      setReleaseTag(p.image);
                      setProjDrop(false);
                    }}
                    className="flex-1 text-left font-extrabold truncate cursor-pointer"
                  >
                    {p.id}
                  </button>
                  <div className="flex items-center gap-1.5">
                    {p.id === curProj?.id && <span className="accent font-extrabold">✓</span>}
                    <button
                      type="button"
                      onClick={() => {
                        setProjDrop(false);
                        deleteProject(p.id);
                      }}
                      className="ink-muted hover:ink px-1 cursor-pointer"
                      title="Delete project"
                    >
                      ×
                    </button>
                  </div>
                </div>
              ))
            )}
          </PortalDropdown>

          <button
            type="button"
            onClick={() => setAddProjOpen(true)}
            className="btn-primary px-2.5 py-2 text-[11px] mono uppercase cursor-pointer"
          >
            + PROJECT
          </button>

          {curProj && (
            <>
              <button
                ref={envBtnRef}
                type="button"
                onClick={() => setEnvDrop((v) => !v)}
                className="w-40 flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg border strong-border surface hover:bg-[var(--surface-alt)] cursor-pointer transition-colors"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span className="mono text-[10px] font-extrabold px-1.5 py-0.5 rounded bg-accent shrink-0">ENV</span>
                  <span className="mono text-sm font-extrabold uppercase truncate">{curEnv?.name || '—'}</span>
                </span>
                <ChevronDown size={14} className="ink-soft shrink-0" />
              </button>

              <PortalDropdown open={envDrop} onClose={() => setEnvDrop(false)} triggerRef={envBtnRef} minWidth={240}>
                {curProj.envs.map((e) => (
                  <button
                    key={e.name}
                    type="button"
                    onClick={() => {
                      setEnvName(e.name);
                      setEnvDrop(false);
                    }}
                    className="w-full text-left px-3 py-2 rounded-lg flex items-center justify-between mono text-xs hover:bg-[var(--surface-alt)] cursor-pointer"
                  >
                    <div>
                      <div className="font-extrabold uppercase">{e.name}</div>
                      <div className="text-[10px] ink-muted">{e.domain}</div>
                    </div>
                    {e.name === curEnv?.name && <span className="accent font-extrabold">✓</span>}
                  </button>
                ))}
              </PortalDropdown>

              <button
                type="button"
                onClick={() => setAddEnvOpen(true)}
                className="btn-ghost px-2.5 py-2 text-[11px] mono uppercase cursor-pointer"
              >
                + ENV
              </button>
            </>
          )}
        </div>
      </div>

      {!curProj || !curEnv ? (
        <div className="panel-card p-10 text-center space-y-3 mono">
          <div className="text-sm font-extrabold uppercase">BLUE-GREEN RELEASE CENTER</div>
          <div className="text-xs ink-muted">
            CREATE A PROJECT TO RUN ZERO-DOWNTIME CONTAINER RELEASES WITH HEALTHCHECKS &amp; PER-ENV VARIABLES
          </div>
          <div className="pt-1">
            <button
              type="button"
              onClick={() => setAddProjOpen(true)}
              className="btn-accent px-4 py-2 text-xs uppercase cursor-pointer"
            >
              + NEW PROJECT
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="panel-card p-4 flex flex-wrap items-center justify-between gap-3 mono text-xs">
            <div className="flex items-center gap-2 flex-1 min-w-[240px]">
              <span className="text-[10px] font-extrabold ink-muted shrink-0">IMAGE / TAG</span>
              <input
                value={releaseTag || curProj.image}
                onChange={(e) => setReleaseTag(e.target.value)}
                placeholder="ghcr.io/org/service:v1.2.0"
                className="flex-1 px-3 py-1.5 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] ink-muted">
                TARGET NODE: <b className="ink">{targetNode ? targetNode.id : 'NONE'}</b>
              </span>
              <button
                type="button"
                disabled={releasing || !targetNode}
                onClick={() => deployToSlot(curEnv.activeSlot === 'blue' ? 'green' : 'blue')}
                className="btn-accent px-4 py-1.5 text-xs uppercase cursor-pointer disabled:opacity-45"
              >
                {releasing
                  ? 'RELEASING...'
                  : `DEPLOY → ${(curEnv.activeSlot === 'blue' ? 'green' : 'blue').toUpperCase()}`}
              </button>
            </div>
          </div>

          <div className="panel-card p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b hairline mono text-xs">
              <div className="flex items-center gap-2">
                <span className="font-extrabold tracking-wider uppercase">POD SLOTS</span>
                <span
                  className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                    curEnv.activeSlot && targetNode ? 'bg-accent-soft' : 'border hairline ink-muted'
                  }`}
                >
                  {!targetNode ? 'NO SSH NODE' : curEnv.activeSlot ? 'LIVE' : 'NOT DEPLOYED'}
                </span>
              </div>
              <span className="text-[11px] font-bold ink-soft">
                {curEnv.activeSlot
                  ? `${curEnv.domain} → 100% ${curEnv.activeSlot.toUpperCase()} (:${
                      curEnv.activeSlot === 'blue' ? curEnv.bluePort : curEnv.greenPort
                    })`
                  : `${curEnv.domain} → NO ACTIVE SLOT`}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mono text-xs">
              {(['blue', 'green'] as const).map((slot) => {
                const active = curEnv.activeSlot === slot;
                const port = slot === 'blue' ? curEnv.bluePort : curEnv.greenPort;
                return (
                  <div
                    key={slot}
                    className={`rounded-xl p-4 surface-alt ${
                      active ? 'border-2 strong-border' : 'border hairline opacity-85'
                    } space-y-2.5`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <span className={active ? 'dot-live' : 'dot-off'} />
                        <span className="font-extrabold uppercase">SLOT {slot}</span>
                        <span className="ink-muted">127.0.0.1:{port}</span>
                      </div>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-md ${
                          active ? 'bg-accent-soft' : 'border hairline ink-muted'
                        }`}
                      >
                        {active ? 'SERVING' : 'STANDBY'}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 pt-1">
                      <div className="text-[11px] ink-muted truncate">
                        {active && curEnv.deployedImage ? curEnv.deployedImage : `CONTAINER :${curProj.containerPort}`}
                      </div>
                      {!active && (
                        <button
                          type="button"
                          disabled={releasing || !targetNode}
                          onClick={() => deployToSlot(slot)}
                          className="btn-primary px-2.5 py-1 text-[10px] uppercase shrink-0 cursor-pointer disabled:opacity-40"
                        >
                          DEPLOY &amp; SWITCH
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="panel-card p-4 space-y-3 mono text-xs">
            <div className="font-extrabold tracking-wider uppercase">
              {curEnv.name.toUpperCase()}.ENV VARIABLES ({curEnv.vars.length})
            </div>
            <div className="divide-y divide-[var(--line)] border hairline rounded-lg px-3">
              {curEnv.vars.map((v) => (
                <div key={v.k} className="py-2 flex items-center justify-between gap-2">
                  <div className="min-w-0 truncate">
                    <span className="font-extrabold">{v.k}</span>
                    <span className="ink-muted mx-1.5">=</span>
                    <span className="ink-soft">{v.secret ? '••••••••' : v.v}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeEnvVar(v.k)}
                    className="ink-muted hover:ink px-1.5 cursor-pointer"
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div className="grid grid-cols-12 gap-2">
              <input
                value={newVarK}
                onChange={(e) => setNewVarK(e.target.value)}
                placeholder="KEY"
                className="col-span-4 px-2.5 py-1.5 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
              <input
                type={newVarSec ? 'password' : 'text'}
                value={newVarV}
                onChange={(e) => setNewVarV(e.target.value)}
                placeholder="VALUE"
                className="col-span-5 px-2.5 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
              <label className="col-span-1 flex items-center justify-center gap-1 text-[10px] cursor-pointer" title="Mask value">
                <input type="checkbox" checked={newVarSec} onChange={(e) => setNewVarSec(e.target.checked)} />
                SEC
              </label>
              <button
                type="button"
                onClick={addEnvVar}
                className="col-span-2 btn-ghost py-1.5 text-center text-[10px] uppercase cursor-pointer"
              >
                + VAR
              </button>
            </div>
          </div>

          {releaseLog && (
            <div
              className="border strong-border rounded-xl overflow-hidden mono text-xs"
              style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
            >
              <div className="px-4 py-2 border-b border-white/10 text-[10px] font-bold" style={{ color: 'var(--term-muted)' }}>
                SSH BLUE-GREEN EXECUTION LOG
              </div>
              <pre className="p-3.5 text-[11px] leading-5 max-h-56 overflow-y-auto whitespace-pre-wrap break-all">
                {releaseLog}
              </pre>
            </div>
          )}
        </div>
      )}

      <Modal open={addProjOpen} title="NEW PROJECT" compact onClose={() => setAddProjOpen(false)}>
        <div className="space-y-4 mono text-xs">
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">PROJECT NAME</label>
            <input
              value={newProjId}
              onChange={(e) => setNewProjId(e.target.value)}
              placeholder="my-service"
              className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="text-[10px] font-bold ink-muted block mb-1">CONTAINER IMAGE</label>
              <input
                value={newProjImage}
                onChange={(e) => setNewProjImage(e.target.value)}
                placeholder="ghcr.io/org/app:latest"
                className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold ink-muted block mb-1">APP PORT</label>
              <input
                value={newProjCPort}
                onChange={(e) => setNewProjCPort(e.target.value)}
                className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setAddProjOpen(false)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button type="button" onClick={createProject} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              CREATE
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={addEnvOpen} title={`NEW ENV // ${curProj?.id || ''}`} compact onClose={() => setAddEnvOpen(false)}>
        <div className="space-y-4 mono text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[10px] font-bold ink-muted block mb-1">ENV NAME</label>
              <input
                value={newEnvName}
                onChange={(e) => setNewEnvName(e.target.value)}
                placeholder="pre / staging"
                className="w-full px-3 py-2 font-bold surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div>
              <label className="text-[10px] font-bold ink-muted block mb-1">BLUE PORT</label>
              <input
                value={newEnvPort}
                onChange={(e) => setNewEnvPort(e.target.value)}
                className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">DOMAIN</label>
            <input
              value={newEnvDom}
              onChange={(e) => setNewEnvDom(e.target.value)}
              placeholder="pre.example.com"
              className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setAddEnvOpen(false)}
              className="btn-ghost w-20 py-1.5 text-center cursor-pointer"
            >
              CANCEL
            </button>
            <button type="button" onClick={createEnv} className="btn-accent w-24 py-1.5 text-center cursor-pointer">
              CREATE
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
