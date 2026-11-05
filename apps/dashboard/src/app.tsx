import { lazy, Suspense, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Activity, Gauge, GitFork, MessagesSquare, Radio, ShieldCheck } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useTelemetry } from './telemetry.ts';

const Chat = lazy(() => import('./chat.tsx'));
const Overview = lazy(() => import('./overview.tsx'));
const Cluster = lazy(() => import('./cluster.tsx'));
const Moderation = lazy(() => import('./moderation.tsx'));
const Benchmarks = lazy(() => import('./benchmarks.tsx'));

type Page = 'overview' | 'chat' | 'cluster' | 'moderation' | 'benchmarks';
const navigation: { id: Page; label: string; icon: LucideIcon }[] = [
  { id: 'overview', label: 'System Overview', icon: Activity },
  { id: 'chat', label: 'Live Chat', icon: MessagesSquare },
  { id: 'cluster', label: 'Distributed Cluster', icon: GitFork },
  { id: 'moderation', label: 'Moderation', icon: ShieldCheck },
  { id: 'benchmarks', label: 'Load Testing', icon: Gauge },
];

function currentPage(): Page {
  return navigation.find(({ id }) => '#' + id === window.location.hash)?.id ?? 'overview';
}

export function App() {
  const [page, selectPage] = useState<Page>(currentPage);
  const [chatOpened, setChatOpened] = useState(() => currentPage() === 'chat');
  const telemetry = useTelemetry();
  useEffect(() => {
    const changePage = () => {
      const target = currentPage();
      if (target === 'chat') setChatOpened(true);
      selectPage(target);
    };
    window.addEventListener('hashchange', changePage);
    return () => window.removeEventListener('hashchange', changePage);
  }, []);
  const { latest, reachable } = telemetry;
  const name = navigation.find(({ id }) => id === page)?.label;
  const partial = latest !== undefined && (latest.gateways.some(({ up }) => !up) || latest.brokers.some(({ up }) => !up));
  const status = reachable ? (partial ? 'Partial telemetry' : 'Telemetry connected') : 'Telemetry unavailable';
  let content: ReactNode;
  switch (page) {
    case 'chat': content = null; break;
    case 'cluster': content = <Cluster latest={latest} />; break;
    case 'moderation': content = <Moderation latest={latest} readings={telemetry.readings} />; break;
    case 'benchmarks': content = <Benchmarks />; break;
    default: content = <Overview telemetry={telemetry} />;
  }
  return (
    <div className="console-shell">
      <aside className="sidebar" aria-label="Console navigation">
        <a href="#overview" className="brand"><span className="brand-mark"><Radio size={22} /></span>
          <span>Live Chat<span className="brand-subtitle">Operations console</span></span>
        </a>
        <nav className="navigation" aria-label="Main navigation">
          {navigation.map(({ id, label, icon: Icon }) => (
            <a href={'#' + id} key={id} className={page === id ? 'nav-link selected' : 'nav-link'} aria-current={page === id ? 'page' : undefined}>
              <Icon size={18} aria-hidden="true" /><span>{label}</span>
            </a>
          ))}
        </nav>
        <div className="sidebar-footer"><span className="status-dot" /> WebSockets · JetStream</div>
      </aside>
      <div className="workspace">
        <header className="topbar"><span>{name}</span><span className={'connection-pill ' + (reachable && !partial ? 'positive' : '')}><span className="status-dot" />{status}</span></header>
        <main className="page">
          {!reachable && latest && <p className="notice"><span className="status-dot" /> Showing the last telemetry sample from {new Date(latest.sampledAt).toLocaleTimeString()}.</p>}
          {chatOpened && <div hidden={page !== 'chat'}>
            <Suspense fallback={<p className="empty-state">Loading live chat…</p>}><Chat channels={latest?.channels} /></Suspense>
          </div>}
          <Suspense fallback={<p className="empty-state">Loading {name?.toLowerCase()}…</p>}>{content}</Suspense>
        </main>
      </div>
    </div>
  );
}
