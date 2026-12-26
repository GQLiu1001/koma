import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api } from '../api/client';
import { Modal } from '../components/Modal';
import { PortalDropdown } from '../components/PortalDropdown';

interface EnvCfg {
  name: string;
  domain: string;
  bluePort: number;
  greenPort: number;
  activeSlot: 'blue' | 'green';
  vars: { k: string; v: string; secret: boolean }[];
}

interface ProjectCfg {
  id: string;
  repo: string;
  envs: EnvCfg[];
}

interface ReleasePageProps {
  nodeId: string;
  toast: (msg: string) => void;
}

let releaseCache: ProjectCfg[] | null = null;

export function ReleasePage({ nodeId, toast }: ReleasePageProps) {
  const [projects, setProjects] = useState<ProjectCfg[]>(releaseCache ?? []);
  const [projId, setProjId] = useState(releaseCache?.[0]?.id ?? '');
  const [envName, setEnvName] = useState(releaseCache?.[0]?.envs[0]?.name ?? '');
  const [projDrop, setProjDrop] = useState(false);
  const [envDrop, setEnvDrop] = useState(false);
  const projBtnRef = useRef<HTMLButtonElement>(null);
  const envBtnRef = useRef<HTMLButtonElement>(null);

  const [addProjOpen, setAddProjOpen] = useState(false);
  const [newProjId, setNewProjId] = useState('');
  const [newProjRepo, setNewProjRepo] = useState('');

  const [addEnvOpen, setAddEnvOpen] = useState(false);
  const [newEnvName, setNewEnvName] = useState('pre');
  const [newEnvDom, setNewEnvDom] = useState('');
  const [newEnvPort, setNewEnvPort] = useState('18080');

  useEffect(() => {
    api
      .getState<ProjectCfg[]>('release_projects')
      .then((res) => {
        if (res.exists && Array.isArray(res.value)) {
          releaseCache = res.value;
          setProjects(res.value);
          if (res.value.length > 0) {
            setProjId((cur) => cur || res.value![0].id);
            setEnvName((cur) => cur || res.value![0].envs[0]?.name || '');
          }
        }
      })
      .catch(() => {});
  }, []);

  const persist = (next: ProjectCfg[]) => {
    releaseCache = next;
    setProjects(next);
    api.setState('release_projects', next).catch(() => toast('ERR // SAVE FAILED'));
  };

  const curProj = projects.find((p) => p.id === projId) || projects[0] || null;
  const curEnv = curProj?.envs.find((e) => e.name === envName) || curProj?.envs[0] || null;

  const createProject = () => {
    const clean = newProjId.trim();
    if (!clean) {
      toast('ERR // PROJECT NAME REQUIRED');
      return;
    }
    const p: ProjectCfg = {
      id: clean,
      repo: newProjRepo.trim() || `github.com/user/${clean}`,
      envs: [
        {
          name: 'prod',
          domain: `${clean}.example.com`,
          bluePort: 8080,
          greenPort: 8081,
          activeSlot: 'blue',
          vars: [{ k: 'APP_ENV', v: 'prod', secret: false }],
        },
      ],
    };
    persist([...projects, p]);
    setProjId(p.id);
    setEnvName('prod');
    setNewProjId('');
    setNewProjRepo('');
    setAddProjOpen(false);
    toast(`CREATED PROJECT // ${p.id}`);
  };

  const createEnv = () => {
    if (!curProj) return;
    const clean = newEnvName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!clean) return;
    const p1 = parseInt(newEnvPort, 10) || 18080;
    const nextEnv: EnvCfg = {
      name: clean,
      domain: newEnvDom.trim() || `${clean}-${curProj.id}.example.com`,
      bluePort: p1,
      greenPort: p1 + 1,
      activeSlot: 'blue',
      vars: [{ k: 'APP_ENV', v: clean, secret: false }],
    };
    persist(projects.map((p) => (p.id === curProj.id ? { ...p, envs: [...p.envs, nextEnv] } : p)));
    setEnvName(clean);
    setAddEnvOpen(false);
    toast(`ADDED ENV // ${clean.toUpperCase()}`);
  };

  const switchSlot = (slot: 'blue' | 'green') => {
    if (!curProj || !curEnv || curEnv.activeSlot === slot) return;
    persist(
      projects.map((p) =>
        p.id === curProj.id
          ? { ...p, envs: p.envs.map((e) => (e.name === curEnv.name ? { ...e, activeSlot: slot } : e)) }
          : p,
      ),
    );
    toast(`TRAFFIC → 100% ${slot.toUpperCase()}`);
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

          <PortalDropdown open={projDrop} onClose={() => setProjDrop(false)} triggerRef={projBtnRef} minWidth={224}>
            {projects.length === 0 ? (
              <div className="px-3 py-3 text-center mono text-[11px] ink-muted">NO PROJECTS</div>
            ) : (
              projects.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    setProjId(p.id);
                    setEnvName(p.envs[0]?.name || '');
                    setProjDrop(false);
                  }}
                  className="w-full text-left px-3 py-2 rounded-lg flex items-center justify-between mono text-xs hover:bg-[var(--surface-alt)] cursor-pointer"
                >
                  <span className="font-extrabold truncate">{p.id}</span>
                  {p.id === curProj?.id && <span className="accent font-extrabold">✓</span>}
                </button>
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
            CREATE A PROJECT TO CONFIGURE ENVIRONMENTS, BLUE/GREEN SLOTS, AND GITHUB ACTIONS ARTIFACT RELEASES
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
        <div className="panel-card p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b hairline mono text-xs">
            <div className="flex items-center gap-2">
              <span className="font-extrabold tracking-wider uppercase">POD SLOTS</span>
              <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-accent-soft">READY</span>
            </div>
            <span className="text-[11px] font-bold ink-soft">
              {curEnv.domain} → 100% {curEnv.activeSlot.toUpperCase()} (:
              {curEnv.activeSlot === 'blue' ? curEnv.bluePort : curEnv.greenPort})
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mono text-xs">
            {(['blue', 'green'] as const).map((slot) => {
              const active = curEnv.activeSlot === slot;
              const port = slot === 'blue' ? curEnv.bluePort : curEnv.greenPort;
              return (
                <div
                  key={slot}
                  className={`rounded-xl p-4 surface-alt ${active ? 'border-2 strong-border' : 'border hairline opacity-80'} space-y-2`}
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
                      NODE: {nodeId || 'UNASSIGNED'} · REPO: {curProj.repo}
                    </div>
                    {!active && (
                      <button
                        type="button"
                        onClick={() => switchSlot(slot)}
                        className="btn-accent px-2.5 py-1 text-[10px] uppercase shrink-0 cursor-pointer"
                      >
                        SWITCH HERE
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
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
          <div>
            <label className="text-[10px] font-bold ink-muted block mb-1">GITHUB REPO</label>
            <input
              value={newProjRepo}
              onChange={(e) => setNewProjRepo(e.target.value)}
              placeholder="github.com/GQLiu1001/my-service"
              className="w-full px-3 py-2 surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button type="button" onClick={() => setAddProjOpen(false)} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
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
            <button type="button" onClick={() => setAddEnvOpen(false)} className="btn-ghost w-20 py-1.5 text-center cursor-pointer">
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
