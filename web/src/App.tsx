import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api/client';
import { Header } from './components/Header';
import { LogViewerModal } from './components/LogViewerModal';
import { Sidebar } from './components/Sidebar';
import { AddNodeModal } from './modals/AddNodeModal';
import { AiOpsModal } from './modals/AiOpsModal';
import { CertsModal } from './modals/CertsModal';
import { GuardModal, type GuardTab } from './modals/GuardModal';
import { DeployPage } from './pages/DeployPage';
import { NodePage } from './pages/NodePage';
import { ProxyPage } from './pages/ProxyPage';
import { ReleasePage } from './pages/ReleasePage';
import { RuntimePage } from './pages/RuntimePage';
import { ServicesPage } from './pages/ServicesPage';
import { SftpPage } from './pages/SftpPage';
import { ShellPage } from './pages/ShellPage';
import { StorePage } from './pages/StorePage';
import type { NodeItem, TabId } from './types/koma';

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('node');
  const [booting, setBooting] = useState(true);
  const [nodes, setNodes] = useState<NodeItem[]>([]);
  const [currentNodeId, setCurrentNodeId] = useState('');
  const [version, setVersion] = useState('0.1.0');
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [proxyEngine, setProxyEngine] = useState<'caddy' | 'nginx'>('caddy');
  const [obsidian, setObsidian] = useState(() => document.documentElement.classList.contains('obsidian'));

  const [addNodeOpen, setAddNodeOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [guardState, setGuardState] = useState<{ open: boolean; tab: GuardTab }>({ open: false, tab: 'alerts' });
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
  }, [refreshMeta]);

  const handleToggleTheme = () => {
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
  };

  const handleRemoveNode = async (id: string) => {
    await api.deleteNode(id);
    toast(`REMOVED // ${id.toUpperCase()}`);
    refreshMeta();
  };

  const handleSelectTab = (tab: TabId) => {
    setActiveTab(tab);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  const currentNode = nodes.find((n) => n.id === currentNodeId) || null;

  return (
    <>
      <Header
        booting={booting}
        obsidian={obsidian}
        nodes={nodes}
        currentNodeId={currentNodeId}
        version={version}
        pendingApprovals={pendingApprovals}
        onSelectNode={(id) => {
          setCurrentNodeId(id);
          toast(`NODE // ${id.toUpperCase()}`);
        }}
        onRemoveNode={handleRemoveNode}
        onOpenAddNode={() => setAddNodeOpen(true)}
        onOpenAi={() => setAiOpen(true)}
        onOpenGuard={() => setGuardState({ open: true, tab: 'alerts' })}
        onToggleTheme={handleToggleTheme}
      />

      <div className="flex-1 flex flex-col md:flex-row min-h-0 overflow-hidden">
        <Sidebar activeTab={activeTab} onSelectTab={handleSelectTab} />
        <div id="workspaceScroll" ref={scrollRef} className="flex-1 overflow-x-hidden min-w-0 min-h-0">
          <main className="p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto space-y-6 min-w-0">
            {activeTab === 'node' && (
              <NodePage
                booting={booting}
                node={currentNode}
                onOpenAddNode={() => setAddNodeOpen(true)}
                onOpenGuard={(tab) => setGuardState({ open: true, tab })}
                onSwitchTab={handleSelectTab}
                toast={toast}
              />
            )}
            {activeTab === 'services' && (
              <ServicesPage
                nodeId={currentNodeId}
                onOpenLogs={(title, fetcher) => setLogModal({ open: true, title, fetcher })}
                toast={toast}
              />
            )}
            {activeTab === 'podman' && (
              <RuntimePage
                key="podman"
                runtime="podman"
                nodeId={currentNodeId}
                onOpenLogs={(title, fetcher) => setLogModal({ open: true, title, fetcher })}
                toast={toast}
              />
            )}
            {activeTab === 'docker' && (
              <RuntimePage
                key="docker"
                runtime="docker"
                nodeId={currentNodeId}
                onOpenLogs={(title, fetcher) => setLogModal({ open: true, title, fetcher })}
                toast={toast}
              />
            )}
            {activeTab === 'release' && <ReleasePage nodeId={currentNodeId} toast={toast} />}
            {activeTab === 'deploy' && <DeployPage nodeId={currentNodeId} toast={toast} />}
            {activeTab === 'sftp' && <SftpPage nodeId={currentNodeId} toast={toast} />}
            {activeTab === 'proxy' && (
              <ProxyPage
                nodeId={currentNodeId}
                engine={proxyEngine}
                onChangeEngine={(e) => {
                  setProxyEngine(e);
                  toast(`PROXY ENGINE // ${e.toUpperCase()}`);
                }}
                onOpenCerts={() => setCertsOpen(true)}
                toast={toast}
              />
            )}
            {activeTab === 'store' && <StorePage nodeId={currentNodeId} toast={toast} />}
            {activeTab === 'shell' && <ShellPage node={currentNode} toast={toast} />}
          </main>
        </div>
      </div>

      <AddNodeModal
        open={addNodeOpen}
        existingNodes={nodes}
        onClose={() => setAddNodeOpen(false)}
        onAdded={(node) => {
          setCurrentNodeId(node.id);
          refreshMeta();
        }}
        toast={toast}
      />

      <GuardModal
        open={guardState.open}
        initialTab={guardState.tab}
        nodeId={currentNodeId}
        onClose={() => setGuardState((s) => ({ ...s, open: false }))}
        toast={toast}
      />

      <AiOpsModal
        open={aiOpen}
        onClose={() => setAiOpen(false)}
        onChanged={refreshMeta}
        toast={toast}
      />

      <CertsModal
        open={certsOpen}
        nodeId={currentNodeId}
        engine={proxyEngine}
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
