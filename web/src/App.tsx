import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import { CommandPalette } from './components/CommandPalette';
import { Header } from './components/Header';
import { LogViewerModal } from './components/LogViewerModal';
import { Sidebar } from './components/Sidebar';
import { AddNodeModal } from './modals/AddNodeModal';
import { AiOpsModal } from './modals/AiOpsModal';
import { CertsModal } from './modals/CertsModal';
import { GuardModal, type GuardTab } from './modals/GuardModal';
import { clearDeployCache, DeployPage } from './pages/DeployPage';
import { clearNodeCache, NodePage } from './pages/NodePage';
import { clearProxyCache, ProxyPage, type ProxyEngine } from './pages/ProxyPage';
import { clearReleaseCache, ReleasePage } from './pages/ReleasePage';
import { clearRuntimeCache, RuntimePage } from './pages/RuntimePage';
import { ServicesPage } from './pages/ServicesPage';
import { clearSftpCache, SftpPage } from './pages/SftpPage';
import { ShellPage } from './pages/ShellPage';
import { clearStoreCache, StorePage } from './pages/StorePage';
import type { BgTaskState } from './api/tasks';
import type { NodeItem, NodeReachability, TabId } from './types/koma';

const SHORTCUT_TABS: Record<string, TabId> = {
  '1': 'node',
  '2': 'services',
  '3': 'podman',
  '4': 'docker',
  '5': 'release',
  '6': 'deploy',
  '7': 'proxy',
  '8': 'sftp',
  '9': 'store',
  '0': 'shell',
};

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('node');
  const [booting, setBooting] = useState(true);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [currentNodeId, setCurrentNodeId] = useState('');
  const [nodeHealth, setNodeHealth] = useState<Record<string, NodeReachability>>({});
  const [workspaceEpoch, setWorkspaceEpoch] = useState(0);
  const [shellVisited, setShellVisited] = useState(false);
  const [releaseFocus, setReleaseFocus] = useState<{
    nodeId: string;
    projId: string;
    envName: string;
    seq: number;
  } | null>(null);
  const [version, setVersion] = useState('0.1.0');
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [proxyEngineByNode, setProxyEngineByNode] = useState<Record<string, ProxyEngine>>({});
  const proxyEngine: ProxyEngine = (currentNodeId && proxyEngineByNode[currentNodeId]) || 'caddy';
  const [obsidian, setObsidian] = useState(() => document.documentElement.classList.contains('obsidian'));

  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [editingNode, setEditingNode] = useState<NodeItem | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [guardState, setGuardState] = useState<{ open: boolean; tab: GuardTab }>({ open: false, tab: 'fail2ban' });
  const [certsOpen, setCertsOpen] = useState(false);
  const [logModal, setLogModal] = useState<{
    open: boolean;
    title: string;
    fetcher: (tail: number) => Promise<string>;
  }>({ open: false, title: '', fetcher: async () => '' });

  const [toastMsg, setToastMsg] = useState('');
  const toastTimer = useRef<number | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);

  const toast = useCallback((msg: string) => {
    setToastMsg(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    const ms = msg.startsWith('ERR') ? 3800 : 2400;
    toastTimer.current = window.setTimeout(() => setToastMsg(''), ms);
  }, []);

  const reportNodeHealth = useCallback((healthKey: string, state: NodeReachability) => {
    if (!healthKey) return;
    setNodeHealth((prev) => (prev[healthKey] === state ? prev : { ...prev, [healthKey]: state }));
  }, []);

  const refreshMeta = useCallback(async () => {
    try {
      const [h, list] = await Promise.all([api.health(), api.listNodes()]);
      setVersion(h.version);
      setPendingApprovals(h.pending_approvals);
      setNodes(list);
      setCurrentNodeId((prev) => (list.some((n) => n.id === prev) ? prev : list[0]?.id || ''));
    } catch {
      // backend unreachable
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    refreshMeta();
    // Poll /api/health + /api/nodes every 5s and on window focus so multi-window node edits & MCP approvals stay in sync
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        refreshMeta();
      }
    }, 5000);
    const onFocus = () => {
      refreshMeta();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', onFocus);
    };
  }, [refreshMeta]);

  const handleSelectTab = useCallback((tab: TabId) => {
    if (tab === 'shell') setShellVisited(true);
    setActiveTab(tab);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.closest('.xterm')),
      );
      if (e.key.toLowerCase() === 'k') {
        // Don't hijack Ctrl+K line-cut inside xterm terminal
        if (target?.closest('.xterm') && e.ctrlKey && !e.metaKey) return;
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (inEditable) return;
      const tab = SHORTCUT_TABS[e.key];
      if (tab) {
        e.preventDefault();
        handleSelectTab(tab);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [handleSelectTab]);

  const handleToggleTheme = useCallback(() => {
    document.documentElement.classList.add('theme-fade');
    const next = !document.documentElement.classList.contains('obsidian');
    document.documentElement.classList.toggle('obsidian', next);
    setObsidian(next);
    try {
      localStorage.setItem('koma-theme', next ? 'obsidian' : 'polar');
    } catch {
      // ignore storage errors
    }
    window.setTimeout(() => document.documentElement.classList.remove('theme-fade'), 220);
    toast(next ? 'THEME // OBSIDIAN' : 'THEME // POLAR');
  }, [toast]);

  const handleRemoveNode = async (id: string) => {
    await api.deleteNode(id);
    toast(`REMOVED // ${id.toUpperCase()}`);
    refreshMeta();
  };

  const currentNode = nodes.find((n) => n.id === currentNodeId) || null;

  return (
    <>
      <Header
        booting={booting}
        obsidian={obsidian}
        nodes={nodes}
        currentNodeId={currentNodeId}
        nodeHealth={nodeHealth}
        onReportNodeHealth={reportNodeHealth}
        version={version}
        pendingApprovals={pendingApprovals}
        onSelectNode={(id) => {
          setCurrentNodeId(id);
        }}
        onSelectTab={handleSelectTab}
        onJumpTask={(t: BgTaskState) => {
          if (t.nodeId && nodes.some((n) => n.id === t.nodeId)) {
            setCurrentNodeId(t.nodeId);
          }
          if (t.tab === 'release' && t.context?.projId) {
            setReleaseFocus({
              nodeId: t.nodeId || currentNodeId,
              projId: t.context.projId,
              envName: t.context.envName || '',
              seq: Date.now(),
            });
          }
          handleSelectTab(t.tab);
        }}
        onEditNode={(n) => {
          setEditingNode(n);
          setAddNodeOpen(true);
        }}
        onRemoveNode={handleRemoveNode}
        onOpenAddNode={() => {
          setEditingNode(null);
          setAddNodeOpen(true);
        }}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenAi={() => setAiOpen(true)}
        onOpenGuard={() => setGuardState({ open: true, tab: 'fail2ban' })}
        onToggleTheme={handleToggleTheme}
        toast={toast}
      />

      <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
        <Sidebar activeTab={activeTab} onSelectTab={handleSelectTab} />
        <div
          id="workspaceScroll"
          ref={scrollRef}
          className={`flex-1 overflow-x-hidden min-w-0 min-h-0 ${
            activeTab === 'node' ? 'node-no-outer-scroll' : ''
          }`}
        >
          <main
            className={
              activeTab === 'node'
                ? 'p-4 sm:px-6 sm:py-4 lg:px-8 lg:py-5 max-w-7xl w-full mx-auto min-w-0 md:h-full md:min-h-0 md:flex md:flex-col'
                : 'p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto space-y-6 min-w-0'
            }
          >
            {activeTab === 'node' && (
              <NodePage
                booting={booting}
                node={currentNode}
                onReportNodeHealth={reportNodeHealth}
                onOpenAddNode={() => {
                  setEditingNode(null);
                  setAddNodeOpen(true);
                }}
                onOpenGuard={(tab) => setGuardState({ open: true, tab })}
                onSwitchTab={handleSelectTab}
                toast={toast}
              />
            )}
            {activeTab === 'services' && (
              <ServicesPage
                node={currentNode}
                onOpenLogs={(title, fetcher) => setLogModal({ open: true, title, fetcher })}
                toast={toast}
              />
            )}
            {activeTab === 'podman' && (
              <RuntimePage
                key={`podman-${workspaceEpoch}`}
                runtime="podman"
                node={currentNode}
                onOpenLogs={(title, fetcher) => setLogModal({ open: true, title, fetcher })}
                toast={toast}
              />
            )}
            {activeTab === 'docker' && (
              <RuntimePage
                key={`docker-${workspaceEpoch}`}
                runtime="docker"
                node={currentNode}
                onOpenLogs={(title, fetcher) => setLogModal({ open: true, title, fetcher })}
                toast={toast}
              />
            )}
            {activeTab === 'release' && (
              <ReleasePage
                key={`release-${workspaceEpoch}`}
                nodes={nodes}
                currentNodeId={currentNodeId}
                focusTarget={releaseFocus}
                toast={toast}
              />
            )}
            {activeTab === 'deploy' && (
              <DeployPage
                key={`deploy-${workspaceEpoch}`}
                node={currentNode}
                onSwitchTab={handleSelectTab}
                toast={toast}
              />
            )}
            {activeTab === 'sftp' && (
              <SftpPage key={`sftp-${workspaceEpoch}`} node={currentNode} toast={toast} />
            )}
            {activeTab === 'proxy' && (
              <ProxyPage
                key={`proxy-${workspaceEpoch}`}
                node={currentNode}
                engine={proxyEngine}
                onChangeEngine={(e) => {
                  if (!currentNodeId) return;
                  setProxyEngineByNode((prev) => ({ ...prev, [currentNodeId]: e }));
                }}
                onOpenCerts={() => setCertsOpen(true)}
                toast={toast}
              />
            )}
            {activeTab === 'store' && (
              <StorePage key={`store-${workspaceEpoch}`} node={currentNode} toast={toast} />
            )}
            {(shellVisited || activeTab === 'shell') && (
              <div className={activeTab === 'shell' ? 'block' : 'hidden'}>
                <ShellPage
                  node={currentNode}
                  allNodes={nodes}
                  visible={activeTab === 'shell'}
                  onSelectNode={setCurrentNodeId}
                  toast={toast}
                />
              </div>
            )}
          </main>
        </div>
      </div>

      <CommandPalette
        open={paletteOpen}
        nodes={nodes}
        currentNodeId={currentNodeId}
        onClose={() => setPaletteOpen(false)}
        onSelectTab={handleSelectTab}
        onSelectNode={(id) => {
          setCurrentNodeId(id);
        }}
        onOpenAddNode={() => {
          setEditingNode(null);
          setAddNodeOpen(true);
        }}
        onOpenAi={() => setAiOpen(true)}
        onOpenGuard={(tab) => setGuardState({ open: true, tab })}
        onOpenCerts={() => setCertsOpen(true)}
        onToggleTheme={handleToggleTheme}
      />

      <AddNodeModal
        open={addNodeOpen}
        editNode={editingNode}
        existingNodes={nodes}
        onClose={() => {
          setAddNodeOpen(false);
          setEditingNode(null);
        }}
        onAdded={(node) => {
          setCurrentNodeId(node.id);
          refreshMeta();
        }}
        toast={toast}
      />

      <GuardModal
        open={guardState.open}
        initialTab={guardState.tab}
        node={currentNode}
        onClose={() => setGuardState((s) => ({ ...s, open: false }))}
        onImported={() => {
          // P0-08: Purge all in-memory page caches & bump workspaceEpoch so mounted Release/Proxy/Store views immediately reload fresh SQLite state!
          clearReleaseCache();
          clearProxyCache();
          clearRuntimeCache();
          clearStoreCache();
          clearDeployCache();
          clearNodeCache();
          clearSftpCache();
          setNodeHealth({});
          setWorkspaceEpoch((n) => n + 1);
          refreshMeta();
        }}
        toast={toast}
      />

      <AiOpsModal open={aiOpen} onClose={() => setAiOpen(false)} onChanged={refreshMeta} toast={toast} />

      <CertsModal
        open={certsOpen}
        node={currentNode}
        engine={proxyEngine === 'nginx' ? 'nginx' : 'caddy'}
        onClose={() => setCertsOpen(false)}
        toast={toast}
      />

      <LogViewerModal
        open={logModal.open}
        title={logModal.title}
        fetchLogs={logModal.fetcher}
        onClose={() => setLogModal((s) => ({ ...s, open: false }))}
      />

      {toastMsg && (
        <div
          key={toastMsg}
          className="toast-anim fixed bottom-5 right-5 px-4 py-2.5 rounded-lg mono text-xs font-bold tracking-wider border-l-4 shadow-lg"
          style={{
            zIndex: 60,
            background: 'var(--inv-bg)',
            color: 'var(--inv-ink)',
            borderLeftColor: 'var(--accent)',
          }}
        >
          {toastMsg}
        </div>
      )}
    </>
  );
}
