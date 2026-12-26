import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Copy, GitCommit, Lock, Plus, RotateCcw, SlidersHorizontal, Terminal } from 'lucide-react';
import { api } from '../api/client';
import { startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { PortalDropdown } from '../components/PortalDropdown';
import { clearProxyCache } from './ProxyPage';
import type { NodeItem } from '../types/koma';

interface EnvVar {
  k: string;
  v: string;
  secret: boolean;
}

interface ReleaseHistoryItem {
  image: string;
  slot: 'blue' | 'green';
  at: string;
  kind?: 'release' | 'rollback';
}

interface EnvCfg {
  name: string;
  domain: string;
  bluePort: number;
  greenPort: number;
  activeSlot: 'blue' | 'green' | null;
  blueImage?: string;
  greenImage?: string;
  deployedImage: string;
  history?: ReleaseHistoryItem[];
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

type StageId = 'start' | 'health' | 'switch' | 'drain';
type StageState = 'idle' | 'running' | 'ok' | 'failed';

let releaseMapCache: Record<string, ProjectCfg> | null = null;

function normalizeLoaded(val: unknown): Record<string, ProjectCfg> {
  if (!val) return {};
  if (Array.isArray(val)) {
    const out: Record<string, ProjectCfg> = {};
    for (const item of val) {
      if (item && typeof item === 'object' && 'id' in item) {
        const p = item as Partial<ProjectCfg> & { id: string };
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

function shortTag(img: string): string {
  if (!img) return '—';
  const afterSlash = img.split('/').pop() || img;
  return afterSlash;
}

function parsePipelineFromLog(
  rawLog: string,
  running: boolean,
  exitCode: number | null,
): {
  targetSlot: 'blue' | 'green' | null;
  candidateTag: string;
  stages: Record<StageId, StageState>;
  activities: { time: string; msg: string; state: StageState }[];
} {
  const stages: Record<StageId, StageState> = {
    start: 'idle',
    health: 'idle',
    switch: 'idle',
    drain: 'idle',
  };
  let targetSlot: 'blue' | 'green' | null = null;
  let candidateTag = '';
  const activities: { time: string; msg: string; state: StageState }[] = [];

  if (!rawLog) {
    return { targetSlot, candidateTag, stages, activities };
  }

  let lastRunningStage: StageId | null = null;
  for (const line of rawLog.split('\n')) {
    const meta = line.match(/^__META__:slot=(blue|green):tag=(.+)$/);
    if (meta) {
      targetSlot = meta[1] as 'blue' | 'green';
      candidateTag = meta[2].trim();
      continue;
    }
    const st = line.match(/^__STAGE__:(start|health|switch|drain):(running|ok|failed):([^|]+)\|(.*)$/);
    if (st) {
      const id = st[1] as StageId;
      const state = st[2] as StageState;
      const ts = st[3].trim();
      const msg = st[4].trim();
      stages[id] = state;
      if (state === 'running') lastRunningStage = id;
      activities.push({ time: ts, msg, state });
    }
  }

  if (!running && exitCode !== null && exitCode !== 0 && lastRunningStage && stages[lastRunningStage] === 'running') {
    stages[lastRunningStage] = 'failed';
  }

  return { targetSlot, candidateTag, stages, activities };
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
  const [newEnvName, setNewEnvName] = useState('staging');
  const [newEnvDom, setNewEnvDom] = useState('');
  const [newEnvPort, setNewEnvPort] = useState('18080');

  const [envDrawerOpen, setEnvDrawerOpen] = useState(false);
  const [rawLogOpen, setRawLogOpen] = useState(false);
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
    toast(`Deleted project ${id}`);
  };

  const curProj = (projId && projMap[projId]) || projects[0] || null;
  const curEnv = curProj?.envs.find((e) => e.name === envName) || curProj?.envs[0] || null;
  const effectiveNodeId = curProj?.targetNodeId || currentNodeId;
  const targetNode = nodes.find((n) => n.id === effectiveNodeId) || null;

  const releaseTaskKey = `release:${curProj?.id || '_'}:${curEnv?.name || '_'}`;
  const releaseTask = useTask(releaseTaskKey);
  const releasing = Boolean(releaseTask?.running);
  const releaseLog = releaseTask?.log || '';

  const pipeline = useMemo(
    () => parsePipelineFromLog(releaseLog, releasing, releaseTask?.exitCode ?? null),
    [releaseLog, releasing, releaseTask?.exitCode],
  );

  const createProject = async () => {
    const clean = newProjId.trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!clean) {
      toast('Enter a valid project name');
      return;
    }
    if (projMap[clean]) {
      toast(`Project '${clean}' already exists`);
      return;
    }
    const p: ProjectCfg = {
      id: clean,
      targetNodeId: currentNodeId,
      image: newProjImage.trim() || 'nginx:1.27-alpine',
      containerPort: parseInt(newProjCPort, 10) || 80,
      envs: [
        {
          name: 'production',
          domain: `${clean}.example.com`,
          bluePort: 18080,
          greenPort: 18081,
          activeSlot: null,
          deployedImage: '',
          vars: [{ k: 'APP_ENV', v: 'production', secret: false }],
        },
      ],
    };
    try {
      await saveProject(p);
      setProjId(p.id);
      setEnvName('production');
      setReleaseTag(p.image);
      setNewProjId('');
      setAddProjOpen(false);
    } catch {
      toast('Failed to save project');
    }
  };

  const createEnv = async () => {
    if (!curProj) return;
    const clean = newEnvName.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
    if (!clean) return;
    if (curProj.envs.some((e) => e.name === clean)) {
      toast(`Environment '${clean}' already exists`);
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
    } catch {
      toast('Failed to save environment');
    }
  };

  const addEnvVar = async () => {
    if (!curProj || !curEnv) return;
    const k = newVarK.trim().replace(/[^a-zA-Z0-9_]/g, '');
    if (!k) return;
    const nextVars = [...curEnv.vars.filter((x) => x.k !== k), { k, v: newVarV, secret: newVarSec }];
    await saveProject({
      ...curProj,
      envs: curProj.envs.map((e) => (e.name === curEnv.name ? { ...e, vars: nextVars } : e)),
    });
    setNewVarK('');
    setNewVarV('');
    setNewVarSec(false);
  };

  const removeEnvVar = async (key: string) => {
    if (!curProj || !curEnv) return;
    await saveProject({
      ...curProj,
      envs: curProj.envs.map((e) =>
        e.name === curEnv.name ? { ...e, vars: e.vars.filter((v) => v.k !== key) } : e,
      ),
    });
  };

  // Strict 4-stage SSH Blue-Green pipeline (supports both fresh 'release' and zero-pull instant 'rollback')
  const deployToSlot = async (targetSlot: 'blue' | 'green', mode: 'release' | 'rollback' = 'release') => {
    if (!curProj || !curEnv || releasing) return;
    if (!targetNode) {
      toast('Connect an SSH host before deploying');
      return;
    }
    const prevSlotImg = targetSlot === 'blue' ? curEnv.blueImage : curEnv.greenImage;
    const isRollback = mode === 'rollback';
    const img = (isRollback ? prevSlotImg || curEnv.deployedImage || curProj.image : releaseTag.trim() || curProj.image).replace(
      /'/g,
      '',
    );
    const targetPort = targetSlot === 'blue' ? curEnv.bluePort : curEnv.greenPort;
    const oldSlot = targetSlot === 'blue' ? 'green' : 'blue';
    const newContainer = `${curProj.id}-${curEnv.name}-${targetSlot}`;
    const oldContainer = `${curProj.id}-${curEnv.name}-${oldSlot}`;
    const rawDomain = curEnv.domain.trim().replace(/'/g, '');
    const isLocalOrIp =
      /^https?:\/\//i.test(rawDomain) ||
      rawDomain === 'localhost' ||
      rawDomain.startsWith(':') ||
      /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(rawDomain) ||
      !rawDomain.includes('.');
    const caddySiteLabel = /^https?:\/\//i.test(rawDomain)
      ? rawDomain
      : isLocalOrIp
        ? `http://${rawDomain}`
        : rawDomain;
    const safeDomain = rawDomain.replace(/^https?:\/\//i, '');
    const nginxConf = `/etc/nginx/conf.d/koma-${curProj.id}-${curEnv.name}.conf`;
    const caddyConf = `/etc/caddy/conf.d/koma-${curProj.id}-${curEnv.name}.caddy`;
    const envFlags = curEnv.vars.map((v) => `-e '${v.k}=${v.v.replace(/'/g, `'\\''`)}'`).join(' ');

    const startStepScript = isRollback
      ? [
          `echo "__STAGE__:start:running:$(ts)|Rolling back to standby ${targetSlot} slot (:${targetPort})"`,
          `($RT network inspect koma-net >/dev/null 2>&1 || $RT network create koma-net >/dev/null 2>&1 || true)`,
          `if $RT container inspect '${newContainer}' >/dev/null 2>&1; then`,
          `  if ! $RT start '${newContainer}'; then echo "__STAGE__:start:failed:$(ts)|Failed to wake standby container"; exit 12; fi`,
          `  echo "__STAGE__:start:ok:$(ts)|Woke preserved ${targetSlot} container (${shortTag(img)})"`,
          `else`,
          `  if ! $RT run -d --restart=always --network koma-net --name '${newContainer}' ${envFlags} -p 127.0.0.1:${targetPort}:${curProj.containerPort} '${img}'; then echo "__STAGE__:start:failed:$(ts)|Rollback container launch failed"; exit 12; fi`,
          `  echo "__STAGE__:start:ok:$(ts)|Recreated ${targetSlot} container (${shortTag(img)})"`,
          `fi`,
        ].join('\n')
      : [
          `echo "__STAGE__:start:running:$(ts)|Starting ${shortTag(img)} on ${targetSlot} (:${targetPort})"`,
          `($RT network inspect koma-net >/dev/null 2>&1 || $RT network create koma-net >/dev/null 2>&1 || true)`,
          `$RT rm -f '${newContainer}' >/dev/null 2>&1 || true`,
          `if ! $RT run -d --pull=always --restart=always --network koma-net --name '${newContainer}' ${envFlags} -p 127.0.0.1:${targetPort}:${curProj.containerPort} '${img}'; then echo "__STAGE__:start:failed:$(ts)|Container launch failed"; exit 12; fi`,
          `echo "__STAGE__:start:ok:$(ts)|${shortTag(img)} container started"`,
        ].join('\n');

    const failCleanupCmd = isRollback
      ? `$RT stop '${newContainer}' >/dev/null 2>&1 || true`
      : `$RT rm -f '${newContainer}' >/dev/null 2>&1 || true`;

    const script = [
      'set -e',
      '[ -f "$HOME/.config/containers/auth.json" ] && export REGISTRY_AUTH_FILE="$HOME/.config/containers/auth.json" || true',
      'ts() { date +%H:%M:%S; }',
      'RT=$(command -v podman >/dev/null 2>&1 && echo podman || (command -v docker >/dev/null 2>&1 && echo docker || echo ""))',
      'if [ -z "$RT" ]; then echo "__STAGE__:start:failed:$(ts)|No container runtime (Podman/Docker) installed"; exit 12; fi',
      startStepScript,
      `echo "__STAGE__:health:running:$(ts)|GET http://127.0.0.1:${targetPort} health probe..."`,
      'OK=0',
      `for i in $(seq 1 45); do sleep 1; if ! $RT inspect -f '{{.State.Running}}' '${newContainer}' 2>/dev/null | grep -qx true; then break; fi; if curl -sSI --max-time 2 "http://127.0.0.1:${targetPort}" >/dev/null 2>&1; then OK=1; break; fi; done`,
      `if [ "$OK" -ne 1 ]; then echo "__STAGE__:health:failed:$(ts)|Health check failed on :${targetPort}"; $RT logs --tail 100 '${newContainer}' >&2 || true; ${failCleanupCmd}; exit 13; fi`,
      `echo "__STAGE__:health:ok:$(ts)|Health check passed (127.0.0.1:${targetPort})"`,
      `echo "__STAGE__:switch:running:$(ts)|Switching proxy traffic -> ${targetSlot} (:${targetPort})"`,
      // Strict proxy switch: NO `|| true` swallowing reload failures! Roll back config & abort if proxy reload fails!
      `if systemctl is-active --quiet nginx 2>/dev/null && [ -d /etc/nginx/conf.d ]; then
         cp -f '${nginxConf}' '${nginxConf}.bak' 2>/dev/null || true
         printf 'server { listen 80; server_name %s; location / { proxy_pass http://127.0.0.1:%d; proxy_set_header Host $host; } }\\n' '${safeDomain}' ${targetPort} > '${nginxConf}'
         if ! (nginx -t && systemctl reload nginx); then
           if [ -f '${nginxConf}.bak' ]; then mv -f '${nginxConf}.bak' '${nginxConf}'; else rm -f '${nginxConf}'; fi
           echo "__STAGE__:switch:failed:$(ts)|Nginx config validation/reload failed (rolled back)"
           exit 14
         fi
       elif systemctl is-active --quiet caddy 2>/dev/null; then
         mkdir -p /etc/caddy/conf.d
         grep -q 'import /etc/caddy/conf.d/\\*.caddy' /etc/caddy/Caddyfile 2>/dev/null || printf '\\nimport /etc/caddy/conf.d/*.caddy\\n' >> /etc/caddy/Caddyfile
         cp -f '${caddyConf}' '${caddyConf}.bak' 2>/dev/null || true
         printf '%s {\\n    reverse_proxy 127.0.0.1:%d\\n}\\n' '${caddySiteLabel}' ${targetPort} > '${caddyConf}'
         if ! (caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 && systemctl reload caddy); then
           if [ -f '${caddyConf}.bak' ]; then mv -f '${caddyConf}.bak' '${caddyConf}'; else rm -f '${caddyConf}'; fi
           echo "__STAGE__:switch:failed:$(ts)|Caddy reload failed (rolled back)"
           exit 14
         fi
       fi`,
      `echo "__STAGE__:switch:ok:$(ts)|100% traffic routed to ${targetSlot} (:${targetPort})"`,
      `echo "__STAGE__:drain:running:$(ts)|Draining previous ${oldSlot} slot"`,
      `$RT stop '${oldContainer}' >/dev/null 2>&1 || true`,
      `echo "__STAGE__:drain:ok:$(ts)|Previous slot stopped cleanly"`,
    ].join('\n');

    const projSnapshot = curProj;
    const envSnapshot = curEnv;
    const nodeSnapshot = targetNode;

    await startStreamingTask({
      key: releaseTaskKey,
      tab: 'release',
      label: `${isRollback ? 'Rollback' : 'Release'} ${projSnapshot.id}`,
      nodeId: nodeSnapshot.id,
      command: script,
      headerLine: `__META__:slot=${targetSlot}:tag=${img}\n`,
      onFinish: async (res) => {
        if (res.exit_code === 0) {
          const stamp = new Date().toTimeString().slice(0, 5);
          const nextHistoryItem: ReleaseHistoryItem = {
            image: img,
            slot: targetSlot,
            at: stamp,
            kind: isRollback ? 'rollback' : 'release',
          };
          const nextProj: ProjectCfg = {
            ...projSnapshot,
            targetNodeId: nodeSnapshot.id,
            image: isRollback ? projSnapshot.image : img,
            envs: projSnapshot.envs.map((e) => {
              if (e.name !== envSnapshot.name) return e;
              const prevHist = e.history || [];
              return {
                ...e,
                activeSlot: targetSlot,
                deployedImage: img,
                blueImage: targetSlot === 'blue' ? img : e.blueImage || (e.activeSlot === 'blue' ? e.deployedImage : undefined),
                greenImage: targetSlot === 'green' ? img : e.greenImage || (e.activeSlot === 'green' ? e.deployedImage : undefined),
                history: [nextHistoryItem, ...prevHist].slice(0, 6),
              };
            }),
          };
          await saveProject(nextProj);
          clearProxyCache();
          toast(`${isRollback ? 'Rolled back to' : 'Live on'} ${targetSlot} (:${targetPort})`);
        } else {
          setRawLogOpen(true);
          toast(`${isRollback ? 'Rollback' : 'Release'} aborted — live traffic unchanged`);
        }
      },
    });
  };

  // Determine real-time visual traffic routing state from live pipeline + persisted activeSlot
  const effectiveLiveSlot: 'blue' | 'green' | null =
    pipeline.stages.switch === 'ok' && pipeline.targetSlot
      ? pipeline.targetSlot
      : curEnv?.activeSlot ?? null;

  const nextCandidateSlot: 'blue' | 'green' = effectiveLiveSlot === 'blue' ? 'green' : 'blue';
  const standbyPrevImage = curEnv
    ? nextCandidateSlot === 'blue'
      ? curEnv.blueImage
      : curEnv.greenImage
    : undefined;
  const canInstantRollback = Boolean(effectiveLiveSlot && standbyPrevImage && !releasing && targetNode);

  const getSlotVisualState = (slot: 'blue' | 'green'): 'live' | 'checking' | 'failed' | 'standby' => {
    const anyFailed = Object.values(pipeline.stages).some((s) => s === 'failed');
    if (pipeline.targetSlot === slot) {
      if (anyFailed && effectiveLiveSlot !== slot) return 'failed';
      if (releasing && effectiveLiveSlot !== slot) return 'checking';
    }
    if (effectiveLiveSlot === slot) return 'live';
    return 'standby';
  };

  const upperPath = 'M 332 108 C 385 108, 375 56, 468 56';
  const lowerPath = 'M 332 128 C 385 128, 375 180, 468 180';

  const stageDefs: { id: StageId; label: string }[] = [
    { id: 'start', label: 'Start' },
    { id: 'health', label: 'Health check' },
    { id: 'switch', label: 'Switch' },
    { id: 'drain', label: 'Drain' },
  ];

  return (
    <section className="page-enter space-y-5">
      {/* Calm Linear-style Breadcrumb Header */}
      <div className="flex flex-wrap items-center justify-between gap-4 border-b hairline pb-3 min-h-[48px]">
        <div className="flex items-center gap-2.5 flex-wrap">
          <h1 className="text-lg font-bold tracking-tight">Release</h1>
          <span className="ink-muted">/</span>

          <button
            ref={projBtnRef}
            type="button"
            onClick={() => setProjDrop((v) => !v)}
            className="flex items-center gap-2 px-2.5 py-1 rounded-lg border hairline surface hover:bg-[var(--surface-alt)] text-xs font-semibold cursor-pointer"
          >
            <span>{curProj ? curProj.id : 'Select project'}</span>
            <ChevronDown size={13} className="ink-muted" />
          </button>

          <PortalDropdown open={projDrop} onClose={() => setProjDrop(false)} triggerRef={projBtnRef} minWidth={220}>
            {projects.length === 0 ? (
              <div className="px-3 py-3 text-center text-xs ink-muted">No projects yet</div>
            ) : (
              projects.map((p) => (
                <div
                  key={p.id}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs hover:bg-[var(--surface-alt)]"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setProjId(p.id);
                      setEnvName(p.envs[0]?.name || '');
                      setReleaseTag(p.image);
                      setProjDrop(false);
                    }}
                    className="flex-1 text-left font-semibold truncate cursor-pointer"
                  >
                    {p.id}
                  </button>
                  <div className="flex items-center gap-1.5">
                    {p.id === curProj?.id && <span className="text-ok font-bold">✓</span>}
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

          {curProj && (
            <>
              <span className="ink-muted">/</span>
              <button
                ref={envBtnRef}
                type="button"
                onClick={() => setEnvDrop((v) => !v)}
                className="flex items-center gap-2 px-2.5 py-1 rounded-lg border hairline surface hover:bg-[var(--surface-alt)] text-xs font-medium cursor-pointer"
              >
                <span className="capitalize">{curEnv?.name || 'env'}</span>
                <ChevronDown size={13} className="ink-muted" />
              </button>

              <PortalDropdown open={envDrop} onClose={() => setEnvDrop(false)} triggerRef={envBtnRef} minWidth={230}>
                {curProj.envs.map((e) => (
                  <button
                    key={e.name}
                    type="button"
                    onClick={() => {
                      setEnvName(e.name);
                      setEnvDrop(false);
                    }}
                    className="w-full text-left px-3 py-2 rounded-lg flex items-center justify-between text-xs hover:bg-[var(--surface-alt)] cursor-pointer"
                  >
                    <div>
                      <div className="font-semibold capitalize">{e.name}</div>
                      <div className="mono text-[10px] ink-muted">{e.domain}</div>
                    </div>
                    {e.name === curEnv?.name && <span className="text-ok font-bold">✓</span>}
                  </button>
                ))}
                <div className="border-t hairline mt-1 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      setEnvDrop(false);
                      setAddEnvOpen(true);
                    }}
                    className="w-full text-left px-3 py-1.5 rounded-lg text-xs ink-soft hover:bg-[var(--surface-alt)] cursor-pointer"
                  >
                    + Add environment…
                  </button>
                </div>
              </PortalDropdown>
            </>
          )}
        </div>

        <div className="flex items-center gap-2">
          {curProj && curEnv && (
            <button
              type="button"
              onClick={() => setEnvDrawerOpen((v) => !v)}
              className="btn-ghost px-2.5 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer"
            >
              <SlidersHorizontal size={12} />
              <span>Env ({curEnv.vars.length})</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setAddProjOpen(true)}
            className="btn-ghost px-2.5 py-1.5 text-xs inline-flex items-center gap-1 cursor-pointer"
          >
            <Plus size={13} />
            <span>Project</span>
          </button>
        </div>
      </div>

      {!curProj || !curEnv ? (
        <div className="panel-card topology-canvas p-12 text-center space-y-3">
          <div className="text-sm font-semibold">Zero-downtime Blue-Green Releases</div>
          <div className="text-xs ink-muted max-w-md mx-auto">
            Create a project to visualize live traffic routing, probe candidate containers before switching upstream, and roll back automatically on failure.
          </div>
          <div className="pt-2">
            <button
              type="button"
              onClick={() => setAddProjOpen(true)}
              className="btn-accent px-4 py-2 text-xs cursor-pointer"
            >
              Create First Project
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Release Action Bar */}
          <div className="panel-card px-4 py-3 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 flex-1 min-w-[240px]">
                <GitCommit size={14} className="ink-muted shrink-0" />
                <input
                  value={releaseTag || curProj.image}
                  onChange={(e) => setReleaseTag(e.target.value)}
                  placeholder="ghcr.io/org/service:v2.4.2"
                  className="flex-1 px-3 py-1.5 mono text-xs font-medium surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                />
              </div>
              <div className="flex items-center gap-2.5">
                <span className="text-xs ink-muted hidden sm:inline">
                  Host: <b className="ink">{targetNode ? targetNode.id : 'None'}</b>
                </span>
                <button
                  type="button"
                  disabled={!canInstantRollback}
                  onClick={() => deployToSlot(nextCandidateSlot, 'rollback')}
                  title={
                    standbyPrevImage
                      ? `Instant rollback to preserved ${nextCandidateSlot} container (${shortTag(standbyPrevImage)})`
                      : 'Available after both Blue & Green slots have served a release'
                  }
                  className="btn-ghost px-3 py-1.5 text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                >
                  <RotateCcw size={12} />
                  <span>
                    Rollback{standbyPrevImage ? ` (${nextCandidateSlot === 'blue' ? 'Blue' : 'Green'})` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={releasing || !targetNode}
                  onClick={() => deployToSlot(nextCandidateSlot, 'release')}
                  className="btn-accent px-4 py-1.5 text-xs cursor-pointer disabled:opacity-45"
                >
                  {releasing
                    ? `Running · ${releaseTask?.elapsedSec ?? 0}s`
                    : `Release to ${nextCandidateSlot === 'blue' ? 'Blue' : 'Green'}`}
                </button>
              </div>
            </div>

            {curEnv.history && curEnv.history.length > 0 && (
              <div className="flex items-center gap-1.5 flex-wrap pt-1 border-t hairline text-[11px]">
                <span className="ink-muted mr-1">Recent:</span>
                {curEnv.history.map((h, idx) => (
                  <button
                    key={`${h.slot}-${h.at}-${idx}`}
                    type="button"
                    onClick={() => setReleaseTag(h.image)}
                    title={`Click to fill image tag: ${h.image}`}
                    className="px-2 py-0.5 rounded-md surface-alt border hairline hover:strong-border mono inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <span className={idx === 0 ? 'dot-healthy' : 'dot-off'} />
                    <span className="font-medium">{shortTag(h.image)}</span>
                    <span className="ink-muted">
                      {h.slot === 'blue' ? 'Blue' : 'Green'} · {h.at}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Live SVG Traffic Topology Canvas */}
          <div className="panel-card topology-canvas p-6 space-y-6">
            <div className="w-full overflow-x-auto">
              <div className="min-w-[680px] relative">
                <svg className="w-full h-[236px]" viewBox="0 0 760 236">
                  {/* Domain Node (Left) */}
                  <g transform="translate(24, 96)">
                    <rect
                      x="0"
                      y="0"
                      width="156"
                      height="44"
                      rx="10"
                      fill="var(--surface)"
                      stroke="var(--line)"
                    />
                    <text
                      x="78"
                      y="26"
                      textAnchor="middle"
                      fill="var(--ink)"
                      fontSize="12"
                      fontWeight="600"
                      fontFamily="ui-monospace, monospace"
                    >
                      {curEnv.domain.length > 19 ? curEnv.domain.slice(0, 18) + '…' : curEnv.domain}
                    </text>
                  </g>

                  {/* Entry Ingress Line -> Proxy Router */}
                  <line
                    x1="180"
                    y1="118"
                    x2="268"
                    y2="118"
                    stroke={effectiveLiveSlot ? 'var(--ink)' : 'var(--ink-muted)'}
                    strokeWidth={effectiveLiveSlot ? '2' : '1.5'}
                    strokeDasharray={effectiveLiveSlot ? undefined : '4 4'}
                  />
                  {effectiveLiveSlot && (
                    <circle r="3" fill="var(--ink)">
                      <animateMotion dur="1.8s" repeatCount="indefinite" path="M 180 118 L 268 118" />
                    </circle>
                  )}

                  {/* Center Router Box */}
                  <g transform="translate(268, 86)">
                    <rect
                      x="0"
                      y="0"
                      width="64"
                      height="64"
                      rx="14"
                      fill="var(--surface)"
                      stroke="var(--line-strong)"
                      strokeWidth="1.6"
                    />
                    {/* Split routing arrows icon */}
                    <path
                      d="M 18 32 L 30 32 C 36 32, 36 22, 44 22 M 30 32 C 36 32, 36 42, 44 42 M 40 18 L 45 22 L 40 26 M 40 38 L 45 42 L 40 46"
                      fill="none"
                      stroke="var(--ink)"
                      strokeWidth="1.8"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                    <text
                      x="32"
                      y="82"
                      textAnchor="middle"
                      fill="var(--ink-soft)"
                      fontSize="11"
                      fontWeight="600"
                    >
                      Router
                    </text>
                  </g>

                  {/* Upper Branch -> Blue Slot */}
                  {(() => {
                    const st = getSlotVisualState('blue');
                    const isLive = st === 'live';
                    const stroke =
                      st === 'failed'
                        ? 'var(--danger)'
                        : st === 'checking'
                          ? 'var(--accent)'
                          : isLive
                            ? 'var(--ink)'
                            : 'var(--ink-muted)';
                    return (
                      <g>
                        <path
                          d={upperPath}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={isLive ? '2.2' : '1.6'}
                          strokeDasharray={isLive ? undefined : '4 4'}
                          opacity={st === 'standby' ? 0.55 : 1}
                        />
                        <text
                          x="418"
                          y="42"
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill={isLive ? 'var(--ink)' : 'var(--ink-muted)'}
                          fontSize="11"
                          fontWeight="600"
                          fontFamily="ui-monospace, monospace"
                        >
                          {isLive ? '100%' : '0%'}
                        </text>
                        {isLive &&
                          [0, 0.7, 1.4].map((delay, i) => (
                            <circle key={i} r="3.2" fill="var(--ink)">
                              <animateMotion
                                dur="2.1s"
                                begin={`${delay}s`}
                                repeatCount="indefinite"
                                path={upperPath}
                              />
                            </circle>
                          ))}
                      </g>
                    );
                  })()}

                  {/* Lower Branch -> Green Slot */}
                  {(() => {
                    const st = getSlotVisualState('green');
                    const isLive = st === 'live';
                    const stroke =
                      st === 'failed'
                        ? 'var(--danger)'
                        : st === 'checking'
                          ? 'var(--accent)'
                          : isLive
                            ? 'var(--ink)'
                            : 'var(--ink-muted)';
                    return (
                      <g>
                        <path
                          d={lowerPath}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={isLive ? '2.2' : '1.6'}
                          strokeDasharray={isLive ? undefined : '4 4'}
                          opacity={st === 'standby' ? 0.55 : 1}
                        />
                        <text
                          x="418"
                          y="194"
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill={isLive ? 'var(--ink)' : 'var(--ink-muted)'}
                          fontSize="11"
                          fontWeight="600"
                          fontFamily="ui-monospace, monospace"
                        >
                          {isLive ? '100%' : '0%'}
                        </text>
                        {isLive &&
                          [0, 0.7, 1.4].map((delay, i) => (
                            <circle key={i} r="3.2" fill="var(--ink)">
                              <animateMotion
                                dur="2.1s"
                                begin={`${delay}s`}
                                repeatCount="indefinite"
                                path={lowerPath}
                              />
                            </circle>
                          ))}
                      </g>
                    );
                  })()}

                  {/* Slot Blue Card (Top Right) & Slot Green Card (Bottom Right) */}
                  {(['blue', 'green'] as const).map((slot) => {
                    const y = slot === 'blue' ? 14 : 138;
                    const port = slot === 'blue' ? curEnv.bluePort : curEnv.greenPort;
                    const st = getSlotVisualState(slot);
                    const slotImg =
                      pipeline.targetSlot === slot && pipeline.candidateTag
                        ? pipeline.candidateTag
                        : (slot === 'blue' ? curEnv.blueImage : curEnv.greenImage) ||
                          (effectiveLiveSlot === slot ? curEnv.deployedImage : '') ||
                          curProj.image;

                    const borderStroke =
                      st === 'checking'
                        ? 'var(--accent)'
                        : st === 'failed'
                          ? 'var(--danger)'
                          : st === 'live'
                            ? 'var(--line-strong)'
                            : 'var(--line)';

                    const statusColor =
                      st === 'live'
                        ? 'var(--ok)'
                        : st === 'checking'
                          ? 'var(--accent)'
                          : st === 'failed'
                            ? 'var(--danger)'
                            : 'var(--ink-muted)';

                    const statusText =
                      st === 'live'
                        ? 'Live'
                        : st === 'checking'
                          ? 'Checking…'
                          : st === 'failed'
                            ? 'Failed'
                            : 'Standby';

                    return (
                      <g key={slot} transform={`translate(472, ${y})`}>
                        <rect
                          x="0"
                          y="0"
                          width="264"
                          height="84"
                          rx="12"
                          fill="var(--surface)"
                          stroke={borderStroke}
                          strokeWidth={st === 'standby' ? '1' : '1.75'}
                        />
                        {/* Layers glyph */}
                        <g transform="translate(20, 26)" stroke={st === 'standby' ? 'var(--ink-muted)' : 'var(--ink)'} fill="none" strokeWidth="1.5">
                          <polygon points="16,2 30,9 16,16 2,9" />
                          <polyline points="2,16 16,23 30,16" />
                          <polyline points="2,23 16,30 30,23" />
                        </g>

                        <text
                          x="66"
                          y="28"
                          fill="var(--ink)"
                          fontSize="14"
                          fontWeight="700"
                          fontFamily="ui-monospace, monospace"
                        >
                          {shortTag(slotImg).slice(0, 21)}
                        </text>
                        <text
                          x="66"
                          y="47"
                          fill="var(--ink-muted)"
                          fontSize="11.5"
                          fontFamily="ui-monospace, monospace"
                        >
                          {slot === 'blue' ? 'Blue' : 'Green'} · :{port}
                        </text>

                        <circle cx="71" cy="64" r="4" fill={statusColor} />
                        <text x="82" y="68" fill={statusColor} fontSize="11.5" fontWeight="600">
                          {statusText}
                        </text>

                        {st === 'standby' && !releasing && targetNode && (() => {
                          const hasSavedSlotBuild = Boolean(
                            slot === 'blue' ? curEnv.blueImage : curEnv.greenImage,
                          );
                          return (
                            <g
                              className="cursor-pointer"
                              onClick={() =>
                                deployToSlot(slot, hasSavedSlotBuild ? 'rollback' : 'release')
                              }
                            >
                              <rect
                                x="178"
                                y="52"
                                width="72"
                                height="22"
                                rx="6"
                                fill="var(--surface-alt)"
                                stroke="var(--line)"
                              />
                              <text
                                x="214"
                                y="66"
                                textAnchor="middle"
                                fill="var(--ink-soft)"
                                fontSize="10.5"
                                fontWeight="600"
                              >
                                {hasSavedSlotBuild ? 'Rollback' : 'Deploy'}
                              </text>
                            </g>
                          );
                        })()}
                      </g>
                    );
                  })}
                </svg>
              </div>
            </div>

            {/* 4-Stage Truthful Horizontal Stepper */}
            <div className="pt-3 border-t hairline">
              <div className="max-w-xl mx-auto grid grid-cols-4 items-center">
                {stageDefs.map((s, i) => {
                  const st = pipeline.stages[s.id];
                  return (
                    <div key={s.id} className="flex flex-col items-center relative">
                      {i > 0 && (
                        <div
                          className="absolute top-3 right-1/2 w-full h-px -z-0"
                          style={{
                            background:
                              st === 'ok' || st === 'running' ? 'var(--ink)' : 'var(--line)',
                          }}
                        />
                      )}
                      <div
                        className="relative z-10 w-6 h-6 rounded-full flex items-center justify-center text-[11px] font-bold surface border"
                        style={{
                          borderColor:
                            st === 'ok'
                              ? 'var(--ok)'
                              : st === 'running'
                                ? 'var(--accent)'
                                : st === 'failed'
                                  ? 'var(--danger)'
                                  : 'var(--line)',
                          background:
                            st === 'ok'
                              ? 'var(--ok)'
                              : st === 'failed'
                                ? 'var(--danger)'
                                : 'var(--surface)',
                          color: st === 'ok' || st === 'failed' ? '#FFF' : 'var(--ink)',
                        }}
                      >
                        {st === 'ok' ? (
                          <Check size={12} strokeWidth={3} />
                        ) : st === 'running' ? (
                          <span
                            className="w-3 h-3 rounded-full border-2 border-t-transparent spin-ring"
                            style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
                          />
                        ) : st === 'failed' ? (
                          '!'
                        ) : (
                          ''
                        )}
                      </div>
                      <span
                        className={`mt-2 text-xs ${
                          st === 'running'
                            ? 'accent font-semibold'
                            : st === 'failed'
                              ? 'text-danger font-semibold'
                              : st === 'ok'
                                ? 'font-medium'
                                : 'ink-muted'
                        }`}
                      >
                        {s.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>

          {/* Environment Variables Inline Drawer (smooth zero-snap accordion) */}
          <div className="koma-collapse" data-open={envDrawerOpen}>
            <div className="koma-collapse-inner">
              <div className="panel-card p-4 space-y-3 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold flex items-center gap-1.5">
                    <Lock size={12} className="ink-muted" />
                    Environment Variables · <span className="mono">{curEnv.name}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setEnvDrawerOpen(false)}
                    className="text-xs ink-muted hover:ink cursor-pointer"
                  >
                    Close
                  </button>
                </div>
                <div className="divide-y divide-[var(--line)] border hairline rounded-lg px-3 mono">
                  {curEnv.vars.map((v) => (
                    <div key={v.k} className="py-2 flex items-center justify-between gap-2">
                      <div className="min-w-0 truncate">
                        <span className="font-semibold">{v.k}</span>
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
                <div className="grid grid-cols-12 gap-2 mono">
                  <input
                    value={newVarK}
                    onChange={(e) => setNewVarK(e.target.value)}
                    placeholder="KEY"
                    className="col-span-4 px-2.5 py-1.5 font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <input
                    type={newVarSec ? 'password' : 'text'}
                    value={newVarV}
                    onChange={(e) => setNewVarV(e.target.value)}
                    placeholder="Value"
                    className="col-span-5 px-2.5 py-1.5 surface border hairline focus:outline-none focus:border-[var(--accent)]"
                  />
                  <label className="col-span-1 flex items-center justify-center gap-1 text-[11px] cursor-pointer">
                    <input type="checkbox" checked={newVarSec} onChange={(e) => setNewVarSec(e.target.checked)} />
                    Sec
                  </label>
                  <button
                    type="button"
                    onClick={addEnvVar}
                    className="col-span-2 btn-ghost py-1.5 text-center text-xs cursor-pointer"
                  >
                    Add
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Clean Activity Timeline + Expandable Raw SSH Log */}
          {(pipeline.activities.length > 0 || releaseLog) && (
            <div className="panel-card p-4 space-y-2.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="font-semibold">Activity</span>
                <div className="flex items-center gap-3">
                  {releaseLog && (
                    <button
                      type="button"
                      onClick={() => {
                        const cleanLog = releaseLog
                          .split('\n')
                          .filter((l) => !l.startsWith('__STAGE__:') && !l.startsWith('__META__:'))
                          .join('\n')
                          .trim();
                        navigator.clipboard
                          ?.writeText(cleanLog || releaseLog)
                          .then(() => toast('Copied release log'))
                          .catch(() => toast('Clipboard permission denied'));
                      }}
                      className="text-[11px] ink-muted hover:ink inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Copy size={11} />
                      <span>Copy log</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setRawLogOpen((v) => !v)}
                    className="text-[11px] ink-muted hover:ink inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Terminal size={11} />
                    <span>{rawLogOpen ? 'Hide raw SSH log' : 'Raw SSH log'}</span>
                  </button>
                </div>
              </div>

              {pipeline.activities.length > 0 && (
                <div className="space-y-1.5 mono text-[11px]">
                  {pipeline.activities.map((a, idx) => (
                    <div key={idx} className="flex items-center gap-4">
                      <span className="ink-muted w-16 shrink-0">{a.time}</span>
                      <span
                        className={
                          a.state === 'failed'
                            ? 'text-danger font-semibold'
                            : a.state === 'running'
                              ? 'accent font-semibold'
                              : 'ink-soft'
                        }
                      >
                        {a.msg}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              <div className="koma-collapse" data-open={rawLogOpen}>
                <div className="koma-collapse-inner">
                  <pre
                    className="p-3 rounded-lg mono text-[11px] leading-5 h-48 overflow-y-auto whitespace-pre-wrap break-all mt-2"
                    style={{ background: 'var(--term-bg)', color: 'var(--term-ink)' }}
                  >
                    {releaseLog}
                  </pre>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      <Modal open={addProjOpen} title="New Release Project" compact onClose={() => setAddProjOpen(false)}>
        <div className="space-y-4 text-xs">
          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">Project Name</label>
            <input
              value={newProjId}
              onChange={(e) => setNewProjId(e.target.value)}
              placeholder="atlas-api"
              className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="grid grid-cols-3 gap-3">
            <div className="col-span-2">
              <label className="text-[11px] font-medium ink-muted block mb-1">Container Image</label>
              <input
                value={newProjImage}
                onChange={(e) => setNewProjImage(e.target.value)}
                placeholder="ghcr.io/org/app:v1.0.0"
                className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div>
              <label className="text-[11px] font-medium ink-muted block mb-1">App Port</label>
              <input
                value={newProjCPort}
                onChange={(e) => setNewProjCPort(e.target.value)}
                className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setAddProjOpen(false)}
              className="btn-ghost px-3 py-1.5 cursor-pointer"
            >
              Cancel
            </button>
            <button type="button" onClick={createProject} className="btn-accent px-4 py-1.5 cursor-pointer">
              Create
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={addEnvOpen} title={`New Environment · ${curProj?.id || ''}`} compact onClose={() => setAddEnvOpen(false)}>
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="text-[11px] font-medium ink-muted block mb-1">Environment</label>
              <input
                value={newEnvName}
                onChange={(e) => setNewEnvName(e.target.value)}
                placeholder="staging"
                className="w-full px-3 py-2 mono font-semibold surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
            <div>
              <label className="text-[11px] font-medium ink-muted block mb-1">Blue Slot Port</label>
              <input
                value={newEnvPort}
                onChange={(e) => setNewEnvPort(e.target.value)}
                className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
              />
            </div>
          </div>
          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">Domain</label>
            <input
              value={newEnvDom}
              onChange={(e) => setNewEnvDom(e.target.value)}
              placeholder="staging-api.example.com"
              className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
          </div>
          <div className="flex justify-end gap-2 pt-3 border-t hairline">
            <button
              type="button"
              onClick={() => setAddEnvOpen(false)}
              className="btn-ghost px-3 py-1.5 cursor-pointer"
            >
              Cancel
            </button>
            <button type="button" onClick={createEnv} className="btn-accent px-4 py-1.5 cursor-pointer">
              Create
            </button>
          </div>
        </div>
      </Modal>
    </section>
  );
}
