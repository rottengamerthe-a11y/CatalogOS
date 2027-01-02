import { useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Boxes,
  ChevronDown,
  ClipboardCheck,
  FileDown,
  FolderKanban,
  FolderTree,
  HelpCircle,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Menu,
  ScanSearch,
  Search,
  Settings,
  Tags,
  X,
} from 'lucide-react';
import type { CatalogueProject } from '@catalogos/shared';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn, initials } from '@/lib/format';
import { Modal } from './ui';

function NavItem({
  to,
  icon,
  label,
  end,
  badge,
  disabled,
  onClick,
}: {
  to: string;
  icon: React.ReactNode;
  label: string;
  end?: boolean;
  badge?: number;
  disabled?: boolean;
  onClick?: () => void;
}) {
  if (disabled) {
    return (
      <div className="flex h-8 cursor-not-allowed items-center gap-2.5 rounded-md px-2.5 text-[13px] font-medium text-muted/45">
        {icon}
        <span className="truncate">{label}</span>
      </div>
    );
  }
  return (
    <NavLink
      to={to}
      end={end}
      onClick={onClick}
      className={({ isActive }) =>
        cn(
          'group flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] font-medium transition-colors',
          isActive ? 'bg-active text-ink' : 'text-ink-soft hover:bg-hover hover:text-ink',
        )
      }
    >
      {({ isActive }) => (
        <>
          <span className={cn('shrink-0 transition-colors', isActive ? 'text-ink' : 'text-muted group-hover:text-ink-soft')}>{icon}</span>
          <span className="flex-1 truncate">{label}</span>
          {badge !== undefined && badge > 0 && (
            <span className="text-xs font-medium text-muted tabular-nums">{badge > 99 ? '99+' : badge}</span>
          )}
        </>
      )}
    </NavLink>
  );
}

function BrandMark() {
  return (
    <Link to="/" className="flex items-center gap-2">
      <svg viewBox="0 0 20 20" className="h-[18px] w-[18px] shrink-0" aria-hidden>
        <rect width="20" height="20" rx="4" fill="#111827" />
        <rect x="4" y="4.5" width="7.5" height="2.2" rx="0.6" fill="#FFFFFF" />
        <rect x="4" y="8.9" width="12" height="2.2" rx="0.6" fill="#FFFFFF" />
        <rect x="4" y="13.3" width="9" height="2.2" rx="0.6" fill="#1D4ED8" />
      </svg>
      <span className="text-[14px] font-semibold tracking-[-0.02em] text-ink">CatalogOS</span>
    </Link>
  );
}

function resolvePageLabel(pathname: string): string {
  if (pathname === '/') return 'Overview';
  if (pathname === '/projects') return 'Projects';
  if (pathname === '/categories') return 'Categories';
  if (pathname === '/onboarding') return 'Managed onboarding';
  if (pathname === '/settings') return 'Settings & team';
  if (pathname.startsWith('/internal')) return 'Onboarding desk';
  if (pathname.includes('/products/')) return 'Product detail';
  if (pathname.endsWith('/products')) return 'Products';
  if (pathname.endsWith('/validation')) return 'Validation';
  if (pathname.endsWith('/classification')) return 'Classification';
  if (pathname.endsWith('/exports')) return 'Exports';
  if (pathname.startsWith('/projects/')) return 'Files';
  return 'Workspace';
}

export function Layout() {
  const { session, logout, isInternal } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState('');

  const routeProjectId = location.pathname.match(/^\/projects\/([0-9a-f-]{36})/)?.[1];
  const storedProjectId = localStorage.getItem('catalogos.projectId');

  const { data: projects = [] } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
  });

  const activeProject = useMemo(() => {
    return (
      projects.find((p) => p.id === routeProjectId) ??
      projects.find((p) => p.id === storedProjectId) ??
      projects.find((p) => p.status === 'active') ??
      projects[0]
    );
  }, [projects, routeProjectId, storedProjectId]);

  if (activeProject) localStorage.setItem('catalogos.projectId', activeProject.id);
  const projectBase = activeProject ? `/projects/${activeProject.id}` : '/projects';

  const { data: dashboard } = useQuery({
    queryKey: ['dashboard', activeProject?.id ?? 'all'],
    queryFn: () => api<{ waitingReview?: number; criticalIssues?: number; awaitingReview: number }>(
      `/api/dashboard${activeProject ? `?projectId=${activeProject.id}` : ''}`,
    ),
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCmdOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const closeMobile = () => setMobileOpen(false);
  const pageLabel = resolvePageLabel(location.pathname);

  const quickCommands = useMemo(() => {
    const items = [
      { label: 'Overview', section: 'Catalog', to: '/' },
      { label: 'Products', section: 'Catalog', to: `${projectBase}/products` },
      { label: 'Validation queue', section: 'Catalog', to: `${projectBase}/validation` },
      { label: 'ETIM classification', section: 'Catalog', to: `${projectBase}/classification` },
      { label: 'Exports', section: 'Catalog', to: `${projectBase}/exports` },
      { label: 'Categories', section: 'Catalog', to: '/categories' },
      { label: 'All projects', section: 'Workspace', to: '/projects' },
      { label: 'Managed onboarding', section: 'Workspace', to: '/onboarding' },
      { label: 'Settings & team', section: 'Workspace', to: '/settings' },
    ];
    const q = cmdQuery.trim().toLowerCase();
    return q ? items.filter((item) => item.label.toLowerCase().includes(q) || item.section.toLowerCase().includes(q)) : items;
  }, [cmdQuery, projectBase]);

  const nav = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-12 shrink-0 items-center justify-between px-4">
        <BrandMark />
        <button className="rounded-md p-1 text-muted hover:bg-hover lg:hidden" onClick={closeMobile} aria-label="Close menu">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="px-3 pb-2 pt-1">
        <div className="relative">
          <select
            aria-label="Select catalog project"
            value={activeProject?.id ?? ''}
            onChange={(event) => {
              if (event.target.value) navigate(`/projects/${event.target.value}`);
              closeMobile();
            }}
            className="h-[34px] w-full cursor-pointer appearance-none rounded-md border border-line bg-surface px-2.5 pr-7 text-[13px] font-medium text-ink outline-none hover:border-line-strong focus:border-accent"
          >
            {projects.length === 0 && <option value="">No projects yet</option>}
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
        </div>
      </div>

      <nav className="sidebar-scroll mt-2 min-h-0 flex-1 space-y-4 overflow-y-auto px-2.5 pb-3" onClick={closeMobile}>
        <div className="space-y-0.5">
          <NavItem to="/" icon={<LayoutDashboard className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Overview" end />
          <NavItem to={`${projectBase}/products`} icon={<Boxes className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Products" disabled={!activeProject} />
          <NavItem
            to={`${projectBase}/validation`}
            icon={<ClipboardCheck className="h-[15px] w-[15px]" strokeWidth={1.5} />}
            label="Validation"
            badge={dashboard?.criticalIssues ?? 0}
            disabled={!activeProject}
          />
          <NavItem to={`${projectBase}/classification`} icon={<Tags className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Classification" disabled={!activeProject} />
          <NavItem to={`${projectBase}/exports`} icon={<FileDown className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Exports" disabled={!activeProject} />
          <NavItem to="/categories" icon={<FolderTree className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Categories" />
        </div>

        <div className="space-y-0.5">
          <div className="px-2.5 pb-1 text-[11px] font-medium text-muted">Workspace</div>
          <NavItem to="/projects" icon={<FolderKanban className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="All projects" end />
          <NavItem to="/onboarding" icon={<LifeBuoy className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Managed onboarding" />
          <NavItem to="/settings" icon={<Settings className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Settings & team" />
          {isInternal && (
            <NavItem to="/internal" icon={<ScanSearch className="h-[15px] w-[15px]" strokeWidth={1.5} />} label="Onboarding desk" />
          )}
        </div>
      </nav>

      <div className="shrink-0 border-t border-line px-3 py-2.5">
        <div className="flex h-8 items-center gap-2.5">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-[11px] font-semibold text-ink">
            {initials(session?.user.fullName ?? 'U')}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium text-ink">{session?.user.fullName}</div>
          </div>
          <button
            onClick={() => {
              logout();
            }}
            className="rounded-md p-1.5 text-muted hover:bg-hover hover:text-ink"
            title="Demo mode — sign out disabled"
            aria-label="Sign out"
          >
            <LogOut className="h-3.5 w-3.5" strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen bg-paper">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[236px] border-r border-line bg-sidebar lg:block">{nav}</aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-ink/30 backdrop-blur-[1px]" onClick={closeMobile} />
          <aside className="absolute inset-y-0 left-0 w-[260px] border-r border-line bg-sidebar shadow-pop">{nav}</aside>
        </div>
      )}

      <div className="lg:pl-[236px]">
        <header className="sticky top-0 z-20 h-12 border-b border-line bg-surface">
          <div className="flex h-full items-center justify-between gap-4 px-4 sm:px-6">
            <div className="flex min-w-0 items-center gap-2.5">
              <button className="rounded-md p-1.5 text-ink-soft hover:bg-hover lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open menu">
                <Menu className="h-4 w-4" />
              </button>
              <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-[13px]">
                <span className="hidden truncate text-muted sm:inline">{session?.organization.name}</span>
                {activeProject && (
                  <>
                    <span className="hidden text-line-strong sm:inline">/</span>
                    <Link to={projectBase} className="hidden truncate text-muted hover:text-ink md:inline">
                      {activeProject.name}
                    </Link>
                  </>
                )}
                <span className="hidden text-line-strong md:inline">/</span>
                <span className="truncate font-medium text-ink">{pageLabel}</span>
              </nav>
            </div>

            <div className="flex items-center gap-1.5">
              <span className="hidden rounded border border-line bg-subtle px-1.5 py-0.5 text-[11px] font-medium text-muted sm:inline">
                Demo
              </span>
              <button
                type="button"
                onClick={() => {
                  setCmdQuery('');
                  setCmdOpen(true);
                }}
                className="flex h-8 items-center gap-2 rounded-md border border-line bg-subtle px-2.5 text-xs text-muted transition-colors hover:border-line-strong hover:text-ink"
                aria-label="Quick navigation"
              >
                <Search className="h-3.5 w-3.5" strokeWidth={1.5} />
                <span className="hidden sm:inline">Jump to…</span>
                <kbd className="hidden rounded border border-line bg-surface px-1 py-0.5 font-sans text-[10px] font-medium text-muted sm:inline">
                  ⌘K
                </kbd>
              </button>
              <Link
                to="/onboarding"
                className="flex h-8 w-8 items-center justify-center rounded-md text-muted transition-colors hover:bg-hover hover:text-ink"
                title="Onboarding & help"
                aria-label="Onboarding & help"
              >
                <HelpCircle className="h-4 w-4" strokeWidth={1.5} />
              </Link>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1600px] px-6 py-6 sm:px-8">
          <Outlet />
        </main>
      </div>

      <Modal open={cmdOpen} onClose={() => setCmdOpen(false)} title="Quick navigation" width="sm">
        <div className="space-y-3">
          <input
            autoFocus
            value={cmdQuery}
            onChange={(event) => setCmdQuery(event.target.value)}
            placeholder="Type a page or section…"
            className="field h-9"
          />
          <div className="divide-y divide-line-subtle rounded-md border border-line">
            {quickCommands.length === 0 ? (
              <div className="px-3 py-4 text-center text-xs text-muted">No matching views</div>
            ) : (
              quickCommands.map((item) => (
                <button
                  key={item.to}
                  type="button"
                  onClick={() => {
                    setCmdOpen(false);
                    navigate(item.to);
                  }}
                  className="flex w-full items-center justify-between px-3 py-2 text-left text-[13px] text-ink hover:bg-hover"
                >
                  <span className="font-medium">{item.label}</span>
                  <span className="text-xs text-muted">{item.section}</span>
                </button>
              ))
            )}
          </div>
        </div>
      </Modal>
    </div>
  );
}
