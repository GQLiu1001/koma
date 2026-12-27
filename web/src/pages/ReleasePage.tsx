import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronDown,
  Copy,
  GitCommit,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react';
import { api } from '../api/client';
import { startStreamingTask, useTask } from '../api/tasks';
import { Modal } from '../components/Modal';
import { PortalDropdown } from '../components/PortalDropdown';
import { clearProxyCache } from './ProxyPage';
import { nodeSignature, nodeTargetFingerprint, type NodeItem } from '../types/koma';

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
  githubRepo?: string;
  containerPort: number;
  envs: EnvCfg[];
}

interface VersionOption {
  tag: string;
  fullImage: string;
  runNumber?: number;
  title?: string;
  branch?: string;
  timeLabel?: string;
  status: 'ready' | 'building' | 'failed';
  inRegistry: boolean;
  localOnly?: boolean;
  isLatestBuild?: boolean;
}

function splitImageRepoAndTag(img: string): { repo: string; tag: string } {
  const clean = img.trim();
  const lastSlash = clean.lastIndexOf('/');
  const lastColon = clean.lastIndexOf(':');
  if (lastColon > lastSlash) {
    return { repo: clean.slice(0, lastColon), tag: clean.slice(lastColon + 1) || 'latest' };
  }
  return { repo: clean, tag: 'latest' };
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

interface ReleasePageProps {
  nodes: NodeItem[];
  currentNodeId: string;
  focusTarget?: { nodeId?: string; projId: string; envName: string; seq: number } | null;
  toast: (msg: string) => void;
}

function projectStorageKey(nodeId: string, projId: string): string {
  return nodeId ? `${nodeId}::${projId}` : projId;
}

function findProjectEntryKey(
  map: Record<string, ProjectCfg>,
  nodeId: string,
  projId: string,
): string {
  const scoped = projectStorageKey(nodeId, projId);
  if (map[scoped]) return scoped;
  for (const [k, p] of Object.entries(map)) {
    if (p.id === projId && (p.targetNodeId || '') === (nodeId || '')) {
      return k;
    }
  }
  return scoped;
}

interface SlotLiveProbe {
  running: boolean;
  image: string;
  httpCode: number;
}

interface LiveTopologyState {
  status: 'probing' | 'verified' | 'unverified' | 'unreachable';
  reason?: string | null;
  proxyEngine: 'caddy' | 'nginx' | 'none';
  routedPort: number | null;
  blue: SlotLiveProbe;
  green: SlotLiveProbe;
}

function allocateNextSlotPortPair(
  map: Record<string, ProjectCfg>,
  nodeId: string,
  extraEnvs: EnvCfg[] = [],
): number {
  const used = new Set<number>();
  for (const p of Object.values(map)) {
    if (nodeId && p.targetNodeId === nodeId) {
      for (const e of p.envs) {
        used.add(e.bluePort);
        used.add(e.greenPort);
      }
    }
  }
  for (const e of extraEnvs) {
    used.add(e.bluePort);
    used.add(e.greenPort);
  }
  let candidate = 18080;
  while (used.has(candidate) || used.has(candidate + 1)) {
    candidate += 2;
  }
  return candidate;
}

function hasResourcePrefixCollision(
  map: Record<string, ProjectCfg>,
  nodeId: string,
  projId: string,
  envName: string,
  ignoreSamePair = false,
): boolean {
  if (!nodeId) return false;
  const targetPrefix = `${projId}-${envName}`.toLowerCase();
  for (const p of Object.values(map)) {
    if (p.targetNodeId !== nodeId) continue;
    for (const e of p.envs) {
      if (ignoreSamePair && p.id === projId && e.name === envName) continue;
      if (`${p.id}-${e.name}`.toLowerCase() === targetPrefix) {
        return true;
      }
    }
  }
  return false;
}

// Unified reverse-proxy detection used identically by BOTH probeLiveTopology and deployToSlot (P1-08)
const DETECT_ACTIVE_PROXY_SH = [
  'PROXY="none"',
  'CADDY_UP=0; NGINX_UP=0',
  'systemctl is-active --quiet caddy 2>/dev/null && CADDY_UP=1 || true',
  'if systemctl is-active --quiet nginx 2>/dev/null && [ -d /etc/nginx/conf.d ]; then NGINX_UP=1; fi',
  'if [ "$CADDY_UP" -eq 1 ] && [ "$NGINX_UP" -eq 1 ]; then',
  '  OWNER=$(ss -tlnp 2>/dev/null | awk \'$4 ~ /:(80|443)$/ {print $6}\' | head -n1)',
  '  case "$OWNER" in *nginx*) PROXY="nginx" ;; *) PROXY="caddy" ;; esac',
  'elif [ "$CADDY_UP" -eq 1 ]; then PROXY="caddy"',
  'elif [ "$NGINX_UP" -eq 1 ]; then PROXY="nginx"',
  'fi',
].join('\n');

type StageId = 'start' | 'health' | 'switch' | 'drain';
type StageState = 'idle' | 'running' | 'ok' | 'failed';

let releaseMapCache: Record<string, ProjectCfg> | null = null;

interface HostReleaseSelection {
  projId: string;
  envName: string;
  releaseTag: string;
}

const hostSelectionMemory = new Map<string, HostReleaseSelection>();

export function clearReleaseCache() {
  releaseMapCache = null;
  hostSelectionMemory.clear();
}

function normalizeLoaded(val: unknown): Record<string, ProjectCfg> {
  if (!val) return {};
  if (Array.isArray(val)) {
    const out: Record<string, ProjectCfg> = {};
    for (const item of val) {
      if (item && typeof item === 'object' && 'id' in item) {
        const p = item as Partial<ProjectCfg> & { id: string };
        const tNode = p.targetNodeId || '';
        out[projectStorageKey(tNode, p.id)] = {
          id: p.id,
          targetNodeId: tNode,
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

export function ReleasePage({ nodes, currentNodeId, focusTarget, toast }: ReleasePageProps) {
  const [projMap, setProjMap] = useState<Record<string, ProjectCfg>>(releaseMapCache ?? {});
  const hostProjects = useMemo(
    () => (currentNodeId ? Object.values(projMap).filter((p) => p.targetNodeId === currentNodeId) : []),
    [projMap, currentNodeId],
  );
  const unassignedProjects = useMemo(
    () => (currentNodeId ? Object.values(projMap).filter((p) => !p.targetNodeId) : []),
    [projMap, currentNodeId],
  );

  const [selectionByNode, setSelectionByNode] = useState<Record<string, HostReleaseSelection>>(() =>
    Object.fromEntries(hostSelectionMemory.entries()),
  );
  const updateHostSelection = (patch: Partial<HostReleaseSelection>, forNodeId = currentNodeId) => {
    if (!forNodeId) return;
    setSelectionByNode((prev) => {
      const base = prev[forNodeId] || { projId: '', envName: '', releaseTag: '' };
      const next = { ...base, ...patch };
      hostSelectionMemory.set(forNodeId, next);
      return { ...prev, [forNodeId]: next };
    });
  };

  const curSel = currentNodeId ? selectionByNode[currentNodeId] : undefined;
  const curProj = (curSel?.projId ? hostProjects.find((p) => p.id === curSel.projId) : undefined) || hostProjects[0] || null;
  const curEnv = (curSel?.envName ? curProj?.envs.find((e) => e.name === curSel.envName) : undefined) || curProj?.envs[0] || null;
  const releaseTag = curSel?.releaseTag || '';
  const targetNode = nodes.find((n) => n.id === currentNodeId) || null;

  const [boundNodeId, setBoundNodeId] = useState(currentNodeId);
  const [projDrop, setProjDrop] = useState(false);
  const [envDrop, setEnvDrop] = useState(false);
  const projBtnRef = useRef<HTMLButtonElement>(null);
  const envBtnRef = useRef<HTMLButtonElement>(null);

  const [addProjOpen, setAddProjOpen] = useState(false);
  const [newProjId, setNewProjId] = useState('');
  const [newProjImage, setNewProjImage] = useState('nginx:1.27-alpine');
  const [newProjGhRepo, setNewProjGhRepo] = useState('');
  const [newProjCPort, setNewProjCPort] = useState('80');

  // Version catalog dropdown state (Registry tags + GitHub Actions CI builds)
  const [verDrop, setVerDrop] = useState(false);
  const [customTagMode, setCustomTagMode] = useState(false);
  const [versionList, setVersionList] = useState<VersionOption[]>([]);
  const [loadingVersions, setLoadingVersions] = useState(false);
  const [ghRepoDraft, setGhRepoDraft] = useState('');
  const verBtnRef = useRef<HTMLButtonElement>(null);

  const [addEnvOpen, setAddEnvOpen] = useState(false);
  const [newEnvName, setNewEnvName] = useState('staging');
  const [newEnvDom, setNewEnvDom] = useState('');
  const [newEnvPort, setNewEnvPort] = useState('18080');

  const [envDrawerOpen, setEnvDrawerOpen] = useState(false);
  const [rawLogOpen, setRawLogOpen] = useState(false);
  const [newVarK, setNewVarK] = useState('');
  const [newVarV, setNewVarV] = useState('');
  const [newVarSec, setNewVarSec] = useState(false);
  const [liveTopo, setLiveTopo] = useState<LiveTopologyState>({
    status: curProj ? 'probing' : 'unreachable',
    proxyEngine: 'none',
    routedPort: null,
    blue: { running: false, image: '', httpCode: 0 },
    green: { running: false, image: '', httpCode: 0 },
  });
  const activeViewProbeKeyRef = useRef('');

  // Synchronous Frame-0 host isolation reset when switching top-bar SSH node
  if (boundNodeId !== currentNodeId) {
    setBoundNodeId(currentNodeId);
    setProjDrop(false);
    setEnvDrop(false);
    setVerDrop(false);
    setCustomTagMode(false);
    setAddProjOpen(false);
    setAddEnvOpen(false);
    setEnvDrawerOpen(false);
    setRawLogOpen(false);
    setVersionList([]);
    setLoadingVersions(false);
    setLiveTopo({
      status: curProj ? 'probing' : 'unreachable',
      reason: null,
      proxyEngine: 'none',
      routedPort: null,
      blue: { running: false, image: '', httpCode: 0 },
      green: { running: false, image: '', httpCode: 0 },
    });
  }

  useEffect(() => {
    if (!focusTarget?.projId) return;
    const fNode = focusTarget.nodeId || currentNodeId;
    if (!fNode) return;
    const key = findProjectEntryKey(projMap, fNode, focusTarget.projId);
    if (projMap[key]) {
      updateHostSelection(
        {
          projId: focusTarget.projId,
          ...(focusTarget.envName ? { envName: focusTarget.envName } : {}),
        },
        fNode,
      );
    }
  }, [focusTarget?.seq]);

  const syncProjects = () => {
    api
      .getState<unknown>('release_projects')
      .then((res) => {
        if (res.exists && res.value) {
          const map = normalizeLoaded(res.value);
          releaseMapCache = map;
          setProjMap(map);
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

  const saveProject = async (proj: ProjectCfg, explicitStorageKey?: string) => {
    const storageKey = explicitStorageKey || findProjectEntryKey(projMap, proj.targetNodeId, proj.id);
    const res = await api.patchState<Record<string, ProjectCfg>>('release_projects', storageKey, proj);
    const map = normalizeLoaded(res.value);
    releaseMapCache = map;
    setProjMap(map);
  };

  const deleteProject = async (proj: ProjectCfg) => {
    const storageKey = findProjectEntryKey(projMap, proj.targetNodeId, proj.id);
    const res = await api.patchState<Record<string, ProjectCfg>>('release_projects', storageKey, null);
    const map = normalizeLoaded(res.value);
    releaseMapCache = map;
    setProjMap(map);
    if (proj.targetNodeId) {
      const rem = Object.values(map).filter((p) => p.targetNodeId === proj.targetNodeId);
      updateHostSelection(
        {
          projId: rem[0]?.id || '',
          envName: rem[0]?.envs[0]?.name || '',
          releaseTag: rem[0]?.image || '',
        },
        proj.targetNodeId,
      );
    }
    toast(`Deleted project ${proj.id}`);
  };

  const attachUnassignedProject = async (proj: ProjectCfg) => {
    if (!currentNodeId) return;
    if (hostProjects.some((p) => p.id === proj.id)) {
      toast(`Project '${proj.id}' already exists on ${currentNodeId}`);
      return;
    }
    for (const e of proj.envs) {
      if (hasResourcePrefixCollision(projMap, currentNodeId, proj.id, e.name)) {
        toast(`'${proj.id}-${e.name}' collides with an existing project on ${currentNodeId}`);
        return;
      }
    }
    const oldKey = findProjectEntryKey(projMap, '', proj.id);
    const newKey = projectStorageKey(currentNodeId, proj.id);
    const assigned: ProjectCfg = { ...proj, targetNodeId: currentNodeId };
    if (oldKey !== newKey && projMap[oldKey]) {
      await api.patchState<Record<string, ProjectCfg>>('release_projects', oldKey, null);
    }
    await saveProject(assigned, newKey);
    updateHostSelection({ projId: assigned.id, envName: assigned.envs[0]?.name || '', releaseTag: assigned.image });
    toast(`Attached ${assigned.id} to ${currentNodeId}`);
  };

  const activeDiscoverRef = useRef('');

  const discoverVersions = async (autoSelectLatest = true) => {
    if (!curProj) {
      setVersionList([]);
      return;
    }
    const { repo } = splitImageRepoAndTag(curProj.image);
    if (!repo) return;
    const discoverNodeId = targetNode?.id || currentNodeId;
    const discoverProjId = curProj.id;
    const discoverEnvName = curEnv?.name || '';
    const reqKey = `${discoverNodeId}|${discoverProjId}|${repo}|${curProj.githubRepo || ''}`;
    activeDiscoverRef.current = reqKey;
    setLoadingVersions(true);

    const remoteRegistryTags = new Set<string>();
    const localNodeTags = new Set<string>();
    const safeRepo = repo.replace(/'/g, '');

    const sshPromise = targetNode
      ? api
          .exec(
            targetNode.id,
            `[ -f "$HOME/.config/containers/auth.json" ] && export REGISTRY_AUTH_FILE="$HOME/.config/containers/auth.json" || true
if command -v podman >/dev/null 2>&1; then
  podman search --list-tags --limit 40 '${safeRepo}' 2>/dev/null | awk 'NR>1 && $2 != "" {print "REG:" $2}'
  podman images '${safeRepo}' --format 'LOC:{{.Tag}}' 2>/dev/null
elif command -v docker >/dev/null 2>&1; then
  docker images '${safeRepo}' --format 'LOC:{{.Tag}}' 2>/dev/null
fi | grep -v ':<none>$' | sort -u`,
          )
          .then((res) => {
            for (const line of res.stdout.split('\n')) {
              const t = line.trim();
              if (t.startsWith('REG:')) {
                const tag = t.slice(4).trim();
                if (tag && !tag.includes(' ')) remoteRegistryTags.add(tag);
              } else if (t.startsWith('LOC:')) {
                const tag = t.slice(4).trim();
                if (tag && !tag.includes(' ')) localNodeTags.add(tag);
              }
            }
          })
          .catch(() => {})
      : Promise.resolve();

    type GhRunLite = {
      sha7: string;
      runNumber: number;
      title: string;
      branch: string;
      timeLabel: string;
      building: boolean;
      likelyImageWorkflow: boolean;
    };
    const ghRuns: GhRunLite[] = [];

    const ghPromise = curProj.githubRepo
      ? fetch(`https://api.github.com/repos/${curProj.githubRepo}/actions/runs?per_page=20`, {
          signal: AbortSignal.timeout(3800),
        })
          .then((r) => (r.ok ? r.json() : null))
          .then((data: { workflow_runs?: Array<Record<string, unknown>> } | null) => {
            const seenSha = new Set<string>();
            for (const run of data?.workflow_runs || []) {
              const status = String(run.status || '');
              const conclusion = String(run.conclusion || '');
              if (status === 'completed' && conclusion !== 'success') continue;
              const wfMeta = `${String(run.name || '')} ${String(run.path || '')}`.toLowerCase();
              if (/\b(lint|eslint|prettier|codeql|stale|labeler|docs-only)\b/.test(wfMeta) && !/\b(docker|image|build|deploy|release|publish)\b/.test(wfMeta)) {
                continue;
              }
              const sha7 = String(run.head_sha || '').slice(0, 7);
              if (!sha7 || seenSha.has(sha7)) continue;
              seenSha.add(sha7);
              ghRuns.push({
                sha7,
                runNumber: Number(run.run_number || 0),
                title: String(run.display_title || ''),
                branch: String(run.head_branch || ''),
                timeLabel: formatShortTime(String(run.updated_at || run.created_at || '')),
                building: status !== 'completed',
                likelyImageWorkflow: /\b(docker|image|build|deploy|release|publish|ci|cd)\b/.test(wfMeta),
              });
            }
          })
          .catch(() => {})
      : Promise.resolve();

    await Promise.all([sshPromise, ghPromise]);
    if (activeDiscoverRef.current !== reqKey) return;

    const merged: VersionOption[] = [];
    const addedTags = new Set<string>();

    // 1. In-progress CI builds at very top
    for (const r of ghRuns.filter((x) => x.building)) {
      addedTags.add(r.sha7);
      merged.push({
        tag: r.sha7,
        fullImage: `${repo}:${r.sha7}`,
        runNumber: r.runNumber,
        title: r.title,
        branch: r.branch,
        timeLabel: r.timeLabel,
        status: 'building',
        inRegistry: false,
      });
    }

    // 2. Successful CI builds: only mark Latest/confirmed when verified in remoteRegistryTags
    for (const r of ghRuns.filter((x) => !x.building)) {
      if (remoteRegistryTags.size > 0 && !remoteRegistryTags.has(r.sha7)) continue;
      if (remoteRegistryTags.size === 0 && !r.likelyImageWorkflow) continue;
      const inReg = remoteRegistryTags.has(r.sha7);
      const onHost = localNodeTags.has(r.sha7);
      addedTags.add(r.sha7);
      merged.push({
        tag: r.sha7,
        fullImage: `${repo}:${r.sha7}`,
        runNumber: r.runNumber,
        title: inReg ? r.title : onHost ? `${r.title} (cached on host)` : `${r.title} (unverified tag)`,
        branch: r.branch,
        timeLabel: r.timeLabel,
        status: 'ready',
        inRegistry: inReg,
        localOnly: remoteRegistryTags.size > 0 && !inReg && onHost,
      });
    }

    // 3. Any extra immutable tags in remote registry, local host cache, or project history (natural version sort: v10 > v9)
    const extraTags = new Set<string>();
    for (const t of remoteRegistryTags) {
      if (t !== 'latest' && !addedTags.has(t)) extraTags.add(t);
    }
    for (const t of localNodeTags) {
      if (t !== 'latest' && !addedTags.has(t)) extraTags.add(t);
    }
    for (const h of curEnv?.history || []) {
      const parsed = splitImageRepoAndTag(h.image);
      if (parsed.repo === repo && parsed.tag !== 'latest' && !addedTags.has(parsed.tag)) {
        extraTags.add(parsed.tag);
      }
    }
    for (const slotImg of [curEnv?.blueImage, curEnv?.greenImage]) {
      if (!slotImg) continue;
      const parsed = splitImageRepoAndTag(slotImg);
      if (parsed.repo === repo && parsed.tag !== 'latest' && !addedTags.has(parsed.tag)) {
        extraTags.add(parsed.tag);
      }
    }
    const sortedExtras = Array.from(extraTags).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }),
    );
    for (const t of sortedExtras) {
      addedTags.add(t);
      const inReg = remoteRegistryTags.has(t);
      const onHost = localNodeTags.has(t);
      merged.push({
        tag: t,
        fullImage: `${repo}:${t}`,
        title: inReg ? 'Registry image tag' : onHost ? 'Local image on host' : 'Historical release tag',
        status: 'ready',
        inRegistry: inReg,
        localOnly: remoteRegistryTags.size > 0 && !inReg && onHost,
      });
    }

    // 4. Floating :latest fallback option at bottom (P1-06: never mark floating tags or registry images as localOnly!)
    if (
      remoteRegistryTags.has('latest') ||
      localNodeTags.has('latest') ||
      splitImageRepoAndTag(curProj.image).tag === 'latest' ||
      merged.length === 0
    ) {
      const fallbackTag = splitImageRepoAndTag(curProj.image).tag || 'latest';
      if (!addedTags.has(fallbackTag)) {
        const inReg = remoteRegistryTags.has(fallbackTag);
        const onHost = localNodeTags.has(fallbackTag);
        const isFloating = ['latest', 'main', 'master', 'prod', 'production', 'staging', 'pre', 'dev'].includes(
          fallbackTag,
        );
        merged.push({
          tag: fallbackTag,
          fullImage: `${repo}:${fallbackTag}`,
          title: fallbackTag === 'latest' ? 'Floating latest tag' : 'Default configured tag',
          status: 'ready',
          inRegistry: inReg,
          localOnly: !isFloating && !repo.includes('/') && remoteRegistryTags.size > 0 && !inReg && onHost,
        });
      }
    }

    const firstVerifiedReady = merged.find((v) => v.status === 'ready' && v.inRegistry);
    const firstReady = firstVerifiedReady || merged.find((v) => v.status === 'ready');
    if (firstVerifiedReady) firstVerifiedReady.isLatestBuild = true;

    setVersionList(merged);
    setLoadingVersions(false);

    if (autoSelectLatest && firstReady && discoverNodeId) {
      const autoPick = firstVerifiedReady?.fullImage || curProj.image;
      setSelectionByNode((prev) => {
        const base = prev[discoverNodeId] || {
          projId: discoverProjId,
          envName: discoverEnvName,
          releaseTag: '',
        };
        if (base.projId && base.projId !== discoverProjId) return prev;
        let nextTag = base.releaseTag;
        if (!nextTag) {
          nextTag = autoPick;
        } else {
          const parsedPrev = splitImageRepoAndTag(nextTag);
          if (parsedPrev.repo !== repo || (parsedPrev.tag === 'latest' && firstVerifiedReady)) {
            nextTag = autoPick;
          }
        }
        if (nextTag === base.releaseTag && base.projId === discoverProjId) return prev;
        const nextSel: HostReleaseSelection = {
          projId: base.projId || discoverProjId,
          envName: base.envName || discoverEnvName,
          releaseTag: nextTag,
        };
        hostSelectionMemory.set(discoverNodeId, nextSel);
        return { ...prev, [discoverNodeId]: nextSel };
      });
    }
  };

  useEffect(() => {
    setGhRepoDraft(curProj?.githubRepo || '');
    setCustomTagMode(false);
    discoverVersions(true);
  }, [currentNodeId, curProj?.id, curProj?.image, curProj?.githubRepo, targetNode?.id]);

  const saveGithubRepoLink = async () => {
    if (!curProj) return;
    const cleanGh = ghRepoDraft
      .trim()
      .replace(/^https?:\/\/github\.com\//i, '')
      .replace(/\.git$/i, '')
      .replace(/^\/+|\/+$/g, '');
    await saveProject({ ...curProj, githubRepo: cleanGh || undefined });
    toast(cleanGh ? `Linked GitHub CI: ${cleanGh}` : 'Unlinked GitHub repository');
  };

  const releaseTaskKey = `release:${currentNodeId || '_'}:${curProj?.id || '_'}:${curEnv?.name || '_'}`;
  const releaseTask = useTask(releaseTaskKey);
  const releasing = Boolean(releaseTask?.running);
  const releaseLog = releaseTask?.log || '';

  const pipeline = useMemo(
    () => parsePipelineFromLog(releaseLog, releasing, releaseTask?.exitCode ?? null),
    [releaseLog, releasing, releaseTask?.exitCode],
  );

  const currentViewProbeKey =
    targetNode && curProj && curEnv
      ? `${nodeSignature(targetNode)}|${curProj.id}|${curEnv.name}|${curEnv.bluePort}|${curEnv.greenPort}`
      : '';
  activeViewProbeKeyRef.current = currentViewProbeKey;

  const probeLiveTopology = async (
    silent = false,
    projSnap: ProjectCfg | null = curProj,
    envSnap: EnvCfg | null = curEnv,
    nodeSnap: NodeItem | null = targetNode,
  ) => {
    if (!projSnap || !envSnap || !nodeSnap) {
      if (!currentViewProbeKey) {
        setLiveTopo({
          status: 'unreachable',
          reason: null,
          proxyEngine: 'none',
          routedPort: null,
          blue: { running: false, image: '', httpCode: 0 },
          green: { running: false, image: '', httpCode: 0 },
        });
      }
      return;
    }
    const probeKey = `${nodeSignature(nodeSnap)}|${projSnap.id}|${envSnap.name}|${envSnap.bluePort}|${envSnap.greenPort}`;
    if (!silent && activeViewProbeKeyRef.current === probeKey) {
      setLiveTopo((prev) => ({ ...prev, status: 'probing', reason: null }));
    }

    try {
      // P0-01 & P1-09: Probe via Rust ops engine which verifies active running proxy config (Caddy live API / SHA-256 reload stamp) + project prefix collisions!
      const resp = await api.probeReleaseTopology(
        nodeSnap.id,
        {
          proj_id: projSnap.id,
          env_name: envSnap.name,
          domain: envSnap.domain,
          blue_port: envSnap.bluePort,
          green_port: envSnap.greenPort,
        },
        nodeTargetFingerprint(nodeSnap),
      );
      if (activeViewProbeKeyRef.current !== probeKey) return;
      if (resp.status === 'error') {
        setLiveTopo((prev) => ({ ...prev, status: 'unreachable', reason: resp.reason || null }));
        return;
      }
      setLiveTopo({
        status: resp.status === 'unverified' ? 'unverified' : 'verified',
        reason: resp.reason || null,
        proxyEngine:
          resp.proxy_engine === 'caddy' || resp.proxy_engine === 'nginx' ? resp.proxy_engine : 'none',
        routedPort: resp.routed_port,
        blue: {
          running: resp.blue.running,
          image: resp.blue.image,
          httpCode: resp.blue.http_code,
        },
        green: {
          running: resp.green.running,
          image: resp.green.image,
          httpCode: resp.green.http_code,
        },
      });
    } catch {
      if (activeViewProbeKeyRef.current !== probeKey) return;
      setLiveTopo((prev) => ({ ...prev, status: 'unreachable', reason: null }));
    }
  };

  useEffect(() => {
    probeLiveTopology(false);
  }, [currentViewProbeKey]);

  useEffect(() => {
    if (releasing || !currentViewProbeKey) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        probeLiveTopology(true);
      }
    }, 15000);
    return () => window.clearInterval(id);
  }, [currentViewProbeKey, releasing]);

  const createProject = async () => {
    if (!currentNodeId) {
      toast('Connect an SSH host first');
      return;
    }
    const clean = newProjId.trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!clean) {
      toast('Enter a valid project name');
      return;
    }
    if (hostProjects.some((p) => p.id === clean)) {
      toast(`Project '${clean}' already exists on ${currentNodeId}`);
      return;
    }
    if (hasResourcePrefixCollision(projMap, currentNodeId, clean, 'production')) {
      toast(`Project name '${clean}' collides with an existing project-environment container prefix on ${currentNodeId}`);
      return;
    }
    const basePort = allocateNextSlotPortPair(projMap, currentNodeId);
    const cleanGh = newProjGhRepo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
    const p: ProjectCfg = {
      id: clean,
      targetNodeId: currentNodeId,
      image: newProjImage.trim() || 'nginx:1.27-alpine',
      githubRepo: cleanGh || undefined,
      containerPort: parseInt(newProjCPort, 10) || 80,
      envs: [
        {
          name: 'production',
          domain: `${clean}.example.com`,
          bluePort: basePort,
          greenPort: basePort + 1,
          activeSlot: null,
          deployedImage: '',
          vars: [{ k: 'APP_ENV', v: 'production', secret: false }],
        },
      ],
    };
    try {
      await saveProject(p, projectStorageKey(currentNodeId, p.id));
      updateHostSelection({ projId: p.id, envName: 'production', releaseTag: p.image });
      setNewProjId('');
      setNewProjGhRepo('');
      setAddProjOpen(false);
    } catch {
      toast('Failed to save project');
    }
  };

  const createEnv = async () => {
    if (!curProj || !currentNodeId) return;
    const rawTrimmed = newEnvName.trim().toLowerCase();
    if (!/^[a-z0-9_]+$/.test(rawTrimmed)) {
      toast('Environment name must use lowercase letters, digits, or underscores (no hyphens)');
      return;
    }
    const clean = rawTrimmed;
    if (curProj.envs.some((e) => e.name === clean)) {
      toast(`Environment '${clean}' already exists`);
      return;
    }
    if (hasResourcePrefixCollision(projMap, currentNodeId, curProj.id, clean)) {
      toast(`'${curProj.id}-${clean}' collides with another project/environment resource name on ${currentNodeId}`);
      return;
    }
    const p1 = parseInt(newEnvPort, 10) || allocateNextSlotPortPair(projMap, currentNodeId, curProj.envs);
    const conflict = hostProjects.some((p) =>
      p.envs.some(
        (e) =>
          e.bluePort === p1 ||
          e.greenPort === p1 ||
          e.bluePort === p1 + 1 ||
          e.greenPort === p1 + 1,
      ),
    );
    if (conflict) {
      toast(`Ports ${p1}/${p1 + 1} are already assigned to another release slot on ${currentNodeId}`);
      return;
    }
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
      const storageKey = findProjectEntryKey(releaseMapCache ?? projMap, currentNodeId, curProj.id);
      const latestProj = releaseMapCache?.[storageKey] || curProj;
      await saveProject({ ...latestProj, envs: [...latestProj.envs, nextEnv] }, storageKey);
      updateHostSelection({ projId: curProj.id, envName: clean });
      setAddEnvOpen(false);
    } catch {
      toast('Failed to save environment');
    }
  };

  const addEnvVar = async () => {
    if (!curProj || !curEnv || !currentNodeId) return;
    const k = newVarK.trim().replace(/[^a-zA-Z0-9_]/g, '');
    if (!k) return;
    const storageKey = findProjectEntryKey(releaseMapCache ?? projMap, currentNodeId, curProj.id);
    const latestProj = releaseMapCache?.[storageKey] || curProj;
    const latestEnv = latestProj.envs.find((e) => e.name === curEnv.name) || curEnv;
    const nextVars = [...latestEnv.vars.filter((x) => x.k !== k), { k, v: newVarV, secret: newVarSec }];
    const res = await api.patchReleaseEnv<Record<string, ProjectCfg>>(
      curProj.id,
      curEnv.name,
      { vars: nextVars },
      undefined,
      currentNodeId,
    );
    const map = normalizeLoaded(res.value);
    releaseMapCache = map;
    setProjMap(map);
    setNewVarK('');
    setNewVarV('');
    setNewVarSec(false);
  };

  const removeEnvVar = async (key: string) => {
    if (!curProj || !curEnv || !currentNodeId) return;
    const storageKey = findProjectEntryKey(releaseMapCache ?? projMap, currentNodeId, curProj.id);
    const latestProj = releaseMapCache?.[storageKey] || curProj;
    const latestEnv = latestProj.envs.find((e) => e.name === curEnv.name) || curEnv;
    const nextVars = latestEnv.vars.filter((v) => v.k !== key);
    const res = await api.patchReleaseEnv<Record<string, ProjectCfg>>(
      curProj.id,
      curEnv.name,
      { vars: nextVars },
      undefined,
      currentNodeId,
    );
    const map = normalizeLoaded(res.value);
    releaseMapCache = map;
    setProjMap(map);
  };

  // Strict 4-stage SSH Blue-Green pipeline (supports both fresh 'release' and zero-pull instant 'rollback')
  const deployToSlot = async (targetSlot: 'blue' | 'green', mode: 'release' | 'rollback' = 'release') => {
    if (!curProj || !curEnv || releasing) return;
    if (!targetNode) {
      toast('Connect an SSH host before deploying');
      return;
    }
    if (!canMutateSlots) {
      toast('Verify live routing topology first so active traffic is never interrupted');
      return;
    }
    if (hasResourcePrefixCollision(projMap, targetNode.id, curProj.id, curEnv.name, true)) {
      toast(`Resource prefix '${curProj.id}-${curEnv.name}' collides with another project on ${targetNode.id} — rename before releasing`);
      return;
    }
    const prevSlotImg = targetSlot === 'blue' ? curEnv.blueImage : curEnv.greenImage;
    const isRollback = mode === 'rollback';
    const img = (
      isRollback ? prevSlotImg || curEnv.deployedImage || curProj.image : releaseTag.trim() || curProj.image
    ).trim();
    const chosenVer = versionList.find((v) => v.fullImage === img);
    const targetPort = targetSlot === 'blue' ? curEnv.bluePort : curEnv.greenPort;

    const projSnapshot = curProj;
    const envSnapshot = curEnv;
    const nodeSnapshot = targetNode;
    const expectedTarget = nodeTargetFingerprint(nodeSnapshot);

    // P0-01, P0-02, P1-06, P1-07, P1-08, P1-09: Execute via Rust ops engine with per-project cross-window mutex
    await startStreamingTask({
      key: releaseTaskKey,
      tab: 'release',
      context: { projId: projSnapshot.id, envName: envSnapshot.name },
      label: `${isRollback ? 'Rollback' : 'Release'} ${projSnapshot.id} (${envSnapshot.name})`,
      nodeId: nodeSnapshot.id,
      expectedTarget,
      endpointUrl: `/api/nodes/${encodeURIComponent(nodeSnapshot.id)}/ops/release/stream`,
      payload: {
        proj_id: projSnapshot.id,
        env_name: envSnapshot.name,
        target_slot: targetSlot,
        image: img,
        local_only: Boolean(chosenVer?.localOnly && !img.includes('/')),
        is_rollback: isRollback,
        domain: envSnapshot.domain,
        container_port: projSnapshot.containerPort,
        blue_port: envSnapshot.bluePort,
        green_port: envSnapshot.greenPort,
        health_path: '/',
        vars: envSnapshot.vars.map((v) => ({ k: v.k, v: v.v })),
      },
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
          const envPatch: Record<string, unknown> = {
            activeSlot: targetSlot,
            deployedImage: img,
            ...(targetSlot === 'blue' ? { blueImage: img } : { greenImage: img }),
            appendHistory: nextHistoryItem,
          };
          let persistedOk = false;
          let targetChangedLocally = false;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const patchRes = await api.patchReleaseEnv<Record<string, ProjectCfg>>(
                projSnapshot.id,
                envSnapshot.name,
                envPatch,
                isRollback ? undefined : img,
                nodeSnapshot.id,
              );
              const map = normalizeLoaded(patchRes.value);
              releaseMapCache = map;
              setProjMap(map);
              // P1-08: Honor backend `applied` boolean instead of assuming HTTP 200 persisted!
              if (patchRes.applied) {
                persistedOk = true;
              } else {
                targetChangedLocally = true;
              }
              break;
            } catch {
              if (attempt === 0) await new Promise((r) => setTimeout(r, 600));
            }
          }
          clearProxyCache();
          await probeLiveTopology(true, projSnapshot, envSnapshot, nodeSnapshot);
          if (persistedOk) {
            toast(`${isRollback ? 'Rolled back to' : 'Live on'} ${targetSlot} (:${targetPort})`);
          } else if (targetChangedLocally) {
            toast(
              `Switched to ${targetSlot} on ${nodeSnapshot.id}, but project was modified/rebound locally so history was not overwritten`,
            );
          } else {
            toast(`Traffic switched to ${targetSlot} on server, but local history save failed`);
          }
        } else {
          setRawLogOpen(true);
          await probeLiveTopology(true, projSnapshot, envSnapshot, nodeSnapshot);
          toast(`${isRollback ? 'Rollback' : 'Release'} aborted — live traffic unchanged`);
        }
      },
    });
  };

  // Strict state precedence (P0-01, P0-02, Section 七 #2):
  // 1. In-flight task ONLY while `releasing === true`
  // 2. Live verified server topology (`liveTopo`)
  // 3. Never let a finished historical task override `liveTopo` or assume `blue` is safe to delete when routing is unverified!
  const liveRoutedSlot: 'blue' | 'green' | null =
    liveTopo.status === 'verified'
      ? liveTopo.routedPort === curEnv?.bluePort
        ? 'blue'
        : liveTopo.routedPort === curEnv?.greenPort
          ? 'green'
          : null
      : null;

  const effectiveLiveSlot: 'blue' | 'green' | null =
    releasing && pipeline.stages.switch === 'ok' && pipeline.targetSlot
      ? pipeline.targetSlot
      : liveTopo.status === 'verified'
        ? liveRoutedSlot
        : null;

  const isInitialEmptyDeploy =
    liveTopo.status === 'verified' &&
    liveTopo.proxyEngine !== 'none' &&
    liveRoutedSlot === null &&
    !liveTopo.blue.running &&
    !liveTopo.green.running;

  const isVerifiedSingleLive =
    liveTopo.status === 'verified' &&
    liveTopo.proxyEngine !== 'none' &&
    (liveRoutedSlot === 'blue' || liveRoutedSlot === 'green');

  const canMutateSlots = Boolean(targetNode && !releasing && (isVerifiedSingleLive || isInitialEmptyDeploy));

  const routingAmbiguous =
    liveTopo.status === 'unverified' ||
    (liveTopo.status === 'verified' && !isVerifiedSingleLive && !isInitialEmptyDeploy);

  const proxyDrift =
    liveTopo.status === 'verified' &&
    Boolean(curEnv?.activeSlot) &&
    liveRoutedSlot !== curEnv?.activeSlot;

  const nextCandidateSlot: 'blue' | 'green' = effectiveLiveSlot === 'blue' ? 'green' : 'blue';
  const standbyPrevImage = curEnv
    ? nextCandidateSlot === 'blue'
      ? curEnv.blueImage
      : curEnv.greenImage
    : undefined;
  const canInstantRollback = Boolean(canMutateSlots && effectiveLiveSlot && standbyPrevImage);

  type SlotVisualState = 'probing' | 'live' | 'degraded' | 'stopped' | 'checking' | 'failed' | 'standby';

  const getSlotVisualState = (slot: 'blue' | 'green'): SlotVisualState => {
    const anyFailed = Object.values(pipeline.stages).some((s) => s === 'failed');
    if (pipeline.targetSlot === slot) {
      if (releasing && effectiveLiveSlot !== slot) return 'checking';
      if (!releasing && anyFailed && effectiveLiveSlot !== slot) return 'failed';
    }
    if (liveTopo.status === 'probing' && !releasing) {
      return 'probing';
    }
    if (liveTopo.status === 'unreachable') {
      return 'standby';
    }
    const slotProbe = slot === 'blue' ? liveTopo.blue : liveTopo.green;
    const isRoutedHere = effectiveLiveSlot === slot;
    if (isRoutedHere) {
      if (!slotProbe.running && !releasing) {
        return 'stopped';
      }
      if (slotProbe.running && (slotProbe.httpCode < 200 || slotProbe.httpCode >= 400)) {
        return 'degraded';
      }
      return 'live';
    }
    // If routing is unverified (e.g. external proxy) yet a slot container is running, show its health honestly instead of pretending it's idle standby
    if (liveRoutedSlot === null && slotProbe.running) {
      return slotProbe.httpCode >= 200 && slotProbe.httpCode < 400 ? 'degraded' : 'stopped';
    }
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

          {hostProjects.length > 0 && (
            <>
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
                {hostProjects.map((p) => (
                  <div
                    key={p.id}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between text-xs hover:bg-[var(--surface-alt)]"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        updateHostSelection({
                          projId: p.id,
                          envName: p.envs[0]?.name || '',
                          releaseTag: p.image,
                        });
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
                          deleteProject(p);
                        }}
                        className="ink-muted hover:ink px-1 cursor-pointer"
                        title="Delete project"
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ))}
              </PortalDropdown>
            </>
          )}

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
                      updateHostSelection({ projId: curProj.id, envName: e.name });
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
                      setNewEnvPort(String(allocateNextSlotPortPair(projMap, currentNodeId, curProj.envs)));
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
            disabled={!currentNodeId}
            onClick={() => setAddProjOpen(true)}
            className="btn-ghost px-2.5 py-1.5 text-xs inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
          >
            <Plus size={13} />
            <span>Project</span>
          </button>
        </div>
      </div>

      {unassignedProjects.length > 0 && currentNodeId && (
        <div className="panel-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="ink-soft">
            Unassigned imported project{unassignedProjects.length > 1 ? 's' : ''}:{' '}
            <b className="mono ink">{unassignedProjects.map((p) => p.id).join(', ')}</b>
          </span>
          <div className="flex items-center gap-2">
            {unassignedProjects.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => attachUnassignedProject(p)}
                className="btn-ghost px-2.5 py-1 text-xs cursor-pointer"
              >
                Attach {p.id} to {currentNodeId}
              </button>
            ))}
          </div>
        </div>
      )}

      {!curProj || !curEnv ? (
        <div className="panel-card topology-canvas p-12 text-center space-y-3">
          <div className="text-sm font-semibold">Zero-downtime Blue-Green Releases</div>
          <div className="text-xs ink-muted max-w-md mx-auto">
            {currentNodeId ? (
              <>
                No release projects on <b className="mono ink">{currentNodeId}</b> yet. Create a project for this host to visualize live traffic routing, probe candidate containers before switching upstream, and roll back automatically on failure.
              </>
            ) : (
              'Connect an SSH host first, then create a project to visualize live traffic routing and run zero-downtime blue-green switches.'
            )}
          </div>
          {currentNodeId && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => setAddProjOpen(true)}
                className="btn-accent px-4 py-2 text-xs cursor-pointer"
              >
                Create First Project
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {/* Release Action Bar with Version Dropdown + Instant Rollback */}
          {(() => {
            const activeTargetImage = releaseTag || curProj.image;
            const selectedVer = versionList.find((v) => v.fullImage === activeTargetImage);
            const liveSlotTag = curEnv.deployedImage ? splitImageRepoAndTag(curEnv.deployedImage).tag : '';
            const standbySlotTag = standbyPrevImage ? splitImageRepoAndTag(standbyPrevImage).tag : '';

            return (
              <div className="panel-card px-4 py-3 text-xs">
                {/* Locked single-row 36px bar: zero wrap & zero 1px height jump between Dropdown and Custom input */}
                <div className="h-9 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-2 flex-1 min-w-0">
                    {customTagMode ? (
                      <>
                        <div className="h-9 px-3 rounded-lg surface-alt border hairline focus-within:border-[var(--accent)] flex items-center gap-2 flex-1 min-w-0">
                          <GitCommit size={14} className="ink-muted shrink-0" />
                          <input
                            value={activeTargetImage}
                            onChange={(e) => updateHostSelection({ projId: curProj.id, releaseTag: e.target.value })}
                            placeholder="registry.example.com/ns/app:tag"
                            className="w-full bg-transparent mono text-xs font-medium focus:outline-none"
                          />
                        </div>
                        <button
                          type="button"
                          onClick={() => setCustomTagMode(false)}
                          className="btn-ghost h-9 px-3 text-xs shrink-0 inline-flex items-center cursor-pointer"
                        >
                          Versions
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          ref={verBtnRef}
                          type="button"
                          onClick={() => setVerDrop((v) => !v)}
                          className="h-9 flex-1 min-w-0 px-3 rounded-lg surface-alt border hairline hover:strong-border flex items-center justify-between gap-2 text-left cursor-pointer"
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <GitCommit size={14} className="accent shrink-0" />
                            <span className="mono font-bold shrink-0">{shortTag(activeTargetImage)}</span>
                            {selectedVer?.runNumber ? (
                              <span className="ink-muted truncate min-w-0">
                                #{selectedVer.runNumber} · {selectedVer.title}
                              </span>
                            ) : selectedVer?.title ? (
                              <span className="ink-muted truncate min-w-0">{selectedVer.title}</span>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {selectedVer?.isLatestBuild && (
                              <span className="px-1.5 py-0.5 rounded bg-ok-soft text-[10px] leading-none font-semibold">
                                Latest
                              </span>
                            )}
                            {selectedVer && selectedVer.tag === liveSlotTag && effectiveLiveSlot && (
                              <span className="px-1.5 py-0.5 rounded surface border hairline text-[10px] leading-none mono ink-muted hidden md:inline">
                                Live · {effectiveLiveSlot === 'blue' ? 'Blue' : 'Green'}
                              </span>
                            )}
                            <ChevronDown size={13} className="ink-muted" />
                          </div>
                        </button>

                        <button
                          type="button"
                          onClick={() => discoverVersions(true)}
                          title="Refresh registry tags & CI builds"
                          className="btn-ghost h-9 w-9 shrink-0 inline-flex items-center justify-center cursor-pointer"
                        >
                          <RefreshCw size={12} className={loadingVersions ? 'animate-spin' : ''} />
                        </button>

                        <button
                          type="button"
                          onClick={() => setCustomTagMode(true)}
                          title="Enter a custom image tag manually"
                          className="btn-ghost h-9 w-9 shrink-0 inline-flex items-center justify-center cursor-pointer"
                        >
                          <Pencil size={12} />
                        </button>

                        <PortalDropdown
                          open={verDrop}
                          onClose={() => setVerDrop(false)}
                          triggerRef={verBtnRef}
                          minWidth={460}
                          maxHeightCap={360}
                        >
                          <div className="px-2.5 py-1.5 flex items-center justify-between text-[11px] ink-muted border-b hairline">
                            <span>
                              Select Build / Tag ({versionList.filter((v) => v.status === 'ready').length} available)
                            </span>
                            {curProj.githubRepo && <span className="mono">{curProj.githubRepo}</span>}
                          </div>

                          {versionList.map((v) => {
                            const isSelected = v.fullImage === activeTargetImage;
                            const isLiveHere = Boolean(effectiveLiveSlot && v.tag === liveSlotTag);
                            const isStandbyHere = Boolean(
                              effectiveLiveSlot && standbySlotTag && v.tag === standbySlotTag && !isLiveHere,
                            );
                            const disabled = v.status === 'building';

                            return (
                              <button
                                key={v.fullImage}
                                type="button"
                                disabled={disabled}
                                onClick={() => {
                                  updateHostSelection({ projId: curProj.id, releaseTag: v.fullImage });
                                  setVerDrop(false);
                                }}
                                className={`w-full text-left px-2.5 py-2 rounded-lg flex items-center justify-between gap-3 text-xs transition-colors ${
                                  disabled
                                    ? 'opacity-65 cursor-not-allowed'
                                    : 'hover:bg-[var(--surface-alt)] cursor-pointer'
                                } ${isSelected ? 'bg-[var(--surface-alt)]' : ''}`}
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="flex items-center gap-2">
                                    <span
                                      className={
                                        v.status === 'building'
                                          ? 'dot-focus'
                                          : isLiveHere
                                            ? 'dot-healthy'
                                            : 'dot-off'
                                      }
                                    />
                                    <span className="mono font-bold">:{v.tag}</span>
                                    {v.runNumber && (
                                      <span className="mono text-[11px] ink-muted">#{v.runNumber}</span>
                                    )}
                                    {v.isLatestBuild && (
                                      <span className="px-1.5 py-0.5 rounded bg-ok-soft text-[10px] font-semibold">
                                        Latest
                                      </span>
                                    )}
                                    {v.status === 'building' && (
                                      <span className="text-[10px] accent font-semibold">Building on CI…</span>
                                    )}
                                    {isLiveHere && effectiveLiveSlot && (
                                      <span className="px-1.5 py-0.5 rounded surface border hairline text-[10px] mono">
                                        Live · {effectiveLiveSlot === 'blue' ? 'Blue' : 'Green'}
                                      </span>
                                    )}
                                    {isStandbyHere && (
                                      <span className="px-1.5 py-0.5 rounded surface border hairline text-[10px] mono ink-muted">
                                        Standby · {nextCandidateSlot === 'blue' ? 'Blue' : 'Green'}
                                      </span>
                                    )}
                                  </div>
                                  {v.title && (
                                    <div className="text-[11px] ink-muted truncate pl-4">{v.title}</div>
                                  )}
                                </div>

                                <div className="flex items-center gap-2 shrink-0 text-[11px] mono ink-muted">
                                  {v.branch && <span>{v.branch}</span>}
                                  {v.timeLabel && <span>{v.timeLabel}</span>}
                                  {isSelected && <span className="text-ok font-bold">✓</span>}
                                </div>
                              </button>
                            );
                          })}

                          <div className="pt-2 mt-1 border-t hairline px-2 pb-1 space-y-1.5">
                            <div className="text-[10px] ink-muted">
                              GitHub Actions Repo (optional, enriches tags with commit message &amp; build #)
                            </div>
                            <div className="flex items-center gap-1.5">
                              <input
                                value={ghRepoDraft}
                                onChange={(e) => setGhRepoDraft(e.target.value)}
                                placeholder="owner/repo"
                                className="flex-1 px-2.5 py-1 rounded mono text-[11px] surface-alt border hairline focus:outline-none focus:border-[var(--accent)]"
                              />
                              <button
                                type="button"
                                onClick={saveGithubRepoLink}
                                className="btn-ghost px-2.5 py-1 text-[11px] cursor-pointer"
                              >
                                Link
                              </button>
                            </div>
                          </div>
                        </PortalDropdown>
                      </>
                    )}
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={!canInstantRollback}
                      onClick={() => deployToSlot(nextCandidateSlot, 'rollback')}
                      title={
                        standbyPrevImage
                          ? `Instant 1-step rollback to preserved ${nextCandidateSlot} container (${shortTag(standbyPrevImage)})`
                          : 'Available after both Blue & Green slots have served a release'
                      }
                      className="btn-ghost h-9 px-3 text-xs inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                    >
                      <RotateCcw size={12} />
                      <span>
                        Rollback{standbyPrevImage ? ` (${nextCandidateSlot === 'blue' ? 'Blue' : 'Green'})` : ''}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={!canMutateSlots}
                      onClick={() => deployToSlot(nextCandidateSlot, 'release')}
                      title={
                        !targetNode
                          ? 'Connect an SSH host first'
                          : liveTopo.status === 'probing'
                            ? 'Verifying live topology on server…'
                            : routingAmbiguous
                              ? 'Live routing cannot be verified — resolve proxy state before deploying'
                              : undefined
                      }
                      className="btn-accent h-9 px-4 text-xs inline-flex items-center cursor-pointer disabled:opacity-45"
                    >
                      {releasing
                        ? `Running · ${releaseTask?.elapsedSec ?? 0}s`
                        : liveTopo.status === 'probing'
                          ? 'Verifying…'
                          : `Release to ${nextCandidateSlot === 'blue' ? 'Blue' : 'Green'}`}
                    </button>
                  </div>
                </div>
              </div>
            );
          })()}

          {(proxyDrift || routingAmbiguous) && (
            <div className="panel-card px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs border-[var(--accent)] bg-accent-soft">
              <span>
                {liveTopo.reason ? (
                  <>
                    Safety lock on <b className="mono">{targetNode?.id}</b>: {liveTopo.reason}
                  </>
                ) : liveTopo.proxyEngine === 'none' ? (
                  <>
                    No active host reverse proxy (Caddy or Nginx) detected on <b className="mono">{targetNode?.id}</b>.
                    Start Caddy or Nginx before running Blue-Green traffic switches.
                  </>
                ) : routingAmbiguous ? (
                  <>
                    Routing unverified on <b className="mono">{targetNode?.id}</b>: running container(s) detected,
                    but {liveTopo.proxyEngine} has no matching upstream route for <b className="mono">{curEnv.domain}</b>.
                    Destructive slot replacement is locked to protect active containers.
                  </>
                ) : (
                  <>
                    Live reverse proxy drift detected on <b className="mono">{targetNode?.id}</b>:{' '}
                    {liveRoutedSlot
                      ? `${liveTopo.proxyEngine} is routing to ${liveRoutedSlot} (:${liveTopo.routedPort}), while last recorded slot was ${curEnv.activeSlot}.`
                      : `${liveTopo.proxyEngine} has no active route file for ${curEnv.domain}.`}
                  </>
                )}
              </span>
              <button
                type="button"
                onClick={() => probeLiveTopology(false)}
                className="btn-ghost px-2.5 py-1 text-xs cursor-pointer"
              >
                Re-verify
              </button>
            </div>
          )}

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
                  {(() => {
                    const activeSlotState = effectiveLiveSlot ? getSlotVisualState(effectiveLiveSlot) : 'standby';
                    const verifiedFlow = activeSlotState === 'live';
                    return (
                      <>
                        <line
                          x1="180"
                          y1="118"
                          x2="268"
                          y2="118"
                          stroke={
                            verifiedFlow
                              ? 'var(--ink)'
                              : activeSlotState === 'degraded' || proxyDrift
                                ? 'var(--accent)'
                                : activeSlotState === 'stopped'
                                  ? 'var(--danger)'
                                  : 'var(--ink-muted)'
                          }
                          strokeWidth={verifiedFlow ? '2' : '1.5'}
                          strokeDasharray={verifiedFlow ? undefined : '4 4'}
                        />
                        {verifiedFlow && (
                          <circle r="3" fill="var(--ink)">
                            <animateMotion dur="1.8s" repeatCount="indefinite" path="M 180 118 L 268 118" />
                          </circle>
                        )}
                      </>
                    );
                  })()}

                  {/* Center Router Box */}
                  <g transform="translate(268, 86)">
                    <rect
                      x="0"
                      y="0"
                      width="64"
                      height="64"
                      rx="14"
                      fill="var(--surface)"
                      stroke={proxyDrift ? 'var(--accent)' : 'var(--line-strong)'}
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
                      {liveTopo.proxyEngine === 'caddy'
                        ? 'Caddy'
                        : liveTopo.proxyEngine === 'nginx'
                          ? 'Nginx'
                          : 'Router'}
                    </text>
                  </g>

                  {/* Upper Branch -> Blue Slot & Lower Branch -> Green Slot */}
                  {(['blue', 'green'] as const).map((slot) => {
                    const branchPath = slot === 'blue' ? upperPath : lowerPath;
                    const labelY = slot === 'blue' ? 42 : 194;
                    const st = getSlotVisualState(slot);
                    const isVerifiedLive = st === 'live';
                    const isRouted = effectiveLiveSlot === slot && st !== 'probing';
                    const stroke =
                      st === 'failed' || st === 'stopped'
                        ? 'var(--danger)'
                        : st === 'checking' || st === 'degraded'
                          ? 'var(--accent)'
                          : isVerifiedLive
                            ? 'var(--ink)'
                            : 'var(--ink-muted)';
                    const branchLabel =
                      st === 'probing'
                        ? '…'
                        : isVerifiedLive
                          ? '100%'
                          : st === 'degraded'
                            ? 'Degraded'
                            : st === 'stopped'
                              ? 'Down'
                              : '0%';
                    return (
                      <g key={`branch-${slot}`}>
                        <path
                          d={branchPath}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={isVerifiedLive ? '2.2' : '1.6'}
                          strokeDasharray={isVerifiedLive ? undefined : '4 4'}
                          opacity={st === 'standby' || st === 'probing' ? 0.55 : 1}
                        />
                        <text
                          x="418"
                          y={labelY}
                          textAnchor="middle"
                          dominantBaseline="central"
                          fill={isRouted ? stroke : 'var(--ink-muted)'}
                          fontSize="11"
                          fontWeight="600"
                          fontFamily="ui-monospace, monospace"
                        >
                          {branchLabel}
                        </text>
                        {isVerifiedLive &&
                          [0, 0.7, 1.4].map((delay, i) => (
                            <circle key={i} r="3.2" fill="var(--ink)">
                              <animateMotion
                                dur="2.1s"
                                begin={`${delay}s`}
                                repeatCount="indefinite"
                                path={branchPath}
                              />
                            </circle>
                          ))}
                      </g>
                    );
                  })}

                  {/* Slot Blue Card (Top Right) & Slot Green Card (Bottom Right) */}
                  {(['blue', 'green'] as const).map((slot) => {
                    const y = slot === 'blue' ? 14 : 138;
                    const port = slot === 'blue' ? curEnv.bluePort : curEnv.greenPort;
                    const st = getSlotVisualState(slot);
                    const liveProbe = slot === 'blue' ? liveTopo.blue : liveTopo.green;
                    const slotImg =
                      releasing && pipeline.targetSlot === slot && pipeline.candidateTag
                        ? pipeline.candidateTag
                        : liveProbe.image ||
                          (slot === 'blue' ? curEnv.blueImage : curEnv.greenImage) ||
                          (effectiveLiveSlot === slot ? curEnv.deployedImage : '') ||
                          curProj.image;

                    const borderStroke =
                      st === 'checking' || st === 'degraded'
                        ? 'var(--accent)'
                        : st === 'failed' || st === 'stopped'
                          ? 'var(--danger)'
                          : st === 'live'
                            ? 'var(--line-strong)'
                            : 'var(--line)';

                    const statusColor =
                      st === 'live'
                        ? 'var(--ok)'
                        : st === 'checking' || st === 'degraded'
                          ? 'var(--accent)'
                          : st === 'failed' || st === 'stopped'
                            ? 'var(--danger)'
                            : 'var(--ink-muted)';

                    const statusText =
                      st === 'live'
                        ? 'Live · Verified'
                        : st === 'probing'
                          ? 'Verifying…'
                          : st === 'checking'
                            ? 'Checking…'
                            : st === 'degraded'
                              ? liveRoutedSlot === null && liveProbe.running
                                ? 'Running · Route Unknown'
                                : `Unhealthy (HTTP ${liveProbe.httpCode || 'ERR'})`
                              : st === 'stopped'
                                ? 'Container Stopped'
                                : st === 'failed'
                                  ? 'Failed'
                                  : liveTopo.status === 'unreachable'
                                    ? 'Host Unreachable'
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

                        {st === 'standby' && canMutateSlots && (() => {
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
          <div>
            <label className="text-[11px] font-medium ink-muted block mb-1">
              GitHub Repository <span className="ink-muted font-normal">(optional · enriches build dropdown)</span>
            </label>
            <input
              value={newProjGhRepo}
              onChange={(e) => setNewProjGhRepo(e.target.value)}
              placeholder="owner/repo"
              className="w-full px-3 py-2 mono surface border hairline focus:outline-none focus:border-[var(--accent)]"
            />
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
