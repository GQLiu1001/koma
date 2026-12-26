import { useLayoutEffect, useRef } from 'react';
import {
  Activity,
  ArrowLeftRight,
  Box,
  Container,
  Folder,
  GitBranch,
  Hexagon,
  Layers,
  Rocket,
  Terminal,
} from 'lucide-react';
import type { TabId } from '../types/koma';

interface SidebarProps {
  activeTab: TabId;
  onSelectTab: (tab: TabId) => void;
}

const GROUPS: { title: string; items: { id: TabId; label: string; icon: typeof Activity }[] }[] = [
  {
    title: 'Host',
    items: [
      { id: 'node', label: 'Node', icon: Activity },
      { id: 'services', label: 'Services', icon: Layers },
      { id: 'podman', label: 'Podman', icon: Hexagon },
      { id: 'docker', label: 'Docker', icon: Container },
    ],
  },
  {
    title: 'Delivery',
    items: [
      { id: 'release', label: 'Release', icon: GitBranch },
      { id: 'deploy', label: 'Deploy', icon: Rocket },
      { id: 'proxy', label: 'Proxy', icon: ArrowLeftRight },
    ],
  },
  {
    title: 'Workspace',
    items: [
      { id: 'sftp', label: 'SFTP', icon: Folder },
      { id: 'store', label: 'Store', icon: Box },
      { id: 'shell', label: 'Shell', icon: Terminal },
    ],
  },
];

export function Sidebar({ activeTab, onSelectTab }: SidebarProps) {
  const navRef = useRef<HTMLElement>(null);
  const indRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const update = () => {
      const nav = navRef.current;
      const ind = indRef.current;
      if (!nav || !ind) return;
      const btn = nav.querySelector<HTMLButtonElement>(`[data-tab="${activeTab}"]`);
      if (!btn) return;
      ind.style.transform = `translateY(${btn.offsetTop + 6}px)`;
      ind.style.height = `${Math.max(16, btn.offsetHeight - 12)}px`;
    };
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [activeTab]);

  return (
    <aside className="surface border-b md:border-b-0 md:border-r hairline md:w-44 shrink-0 flex md:flex-col">
      <nav
        ref={navRef}
        className="relative flex md:flex-col overflow-x-auto md:overflow-visible py-1 md:py-3 gap-0.5 px-2 md:px-0"
      >
        <div id="navIndicator" ref={indRef} className="hidden md:block" />
        {GROUPS.map((g, gi) => (
          <div key={g.title} className="contents md:block">
            <div
              className={`hidden md:block text-[10px] font-medium tracking-wide ink-muted px-4 ${
                gi === 0 ? 'pt-0.5 pb-1' : 'pt-3 pb-1 mt-1.5 border-t hairline'
              }`}
            >
              {g.title}
            </div>
            {g.items.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                data-tab={id}
                type="button"
                onClick={() => onSelectTab(id)}
                className={`nav-item ${
                  activeTab === id ? 'active' : ''
                } w-auto md:w-full flex items-center gap-2.5 px-3 md:px-4 py-2 text-[13px] whitespace-nowrap cursor-pointer`}
              >
                <Icon size={14} strokeWidth={1.85} className="shrink-0" />
                {label}
              </button>
            ))}
          </div>
        ))}
      </nav>
    </aside>
  );
}
