import { useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowLeftRight,
  Boxes,
  ChevronDown,
  ClipboardCheck,
  FileDown,
  FolderKanban,
  FolderTree,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  Menu,
  Plus,
  ScanSearch,
  Settings,
  Tags,
  Users,
  X,
} from 'lucide-react';
import type { CatalogueProject, UsageSummary } from '@catalogos/shared';
import { api } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { cn, initials } from '@/lib/format';
import { Badge, Button } from './ui';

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
      <div className="flex cursor-not-allowed items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] text-paper/30">
        {icon}
        <span>{label}</span>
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
          'group flex items-center gap-2.5 rounded-sm px-2.5 py-2 text-[13px] font-medium transition-colors',
          isActive ? 'bg-paper/[0.09] text-paper' : 'text-paper/60 hover:bg-paper/[0.05] hover:text-paper/90',
        )
      }
    >
      {({ isActive }) => (
        <>
          <span className={cn('transition-colors', isActive ? 'text-accent' : 'text-paper/40 group-hover:text-paper/70')}>{icon}</span>
          <span className="flex-1">{label}</span>
          {badge !== undefined && badge > 0 && (
            <span className="rounded-sm bg-accent/15 px-1 py-0.5 font-mono text-2xs text-accent">{badge > 99 ? '99+' : badge}</span>
          )}
        </>
      )}
    </NavLink>
  );
}

function BrandMark() {
  return (
    <Link to="/" className="flex items-center gap-2.5">
      <svg viewBox="0 0 32 32" className="h-7 w-7 shrink-0" aria-hidden>
        <rect width="32" height="32" rx="5" fill="#F5F4EF" />
        <path d="M8.5 23V9h4.4l3 7.6L18.9 9h4.4v14h-3.1v-8.6l-2.6 6.5h-2L13 14.4V23H8.5Z" fill="#15171A" />
        <circle cx="24.5" cy="10.5" r="2.2" fill="#D6461D" />
      </svg>
      <div className="leading-none">
        <div className="text-[15px] font-semibold tracking-[-0.02em] text-paper">CatalogOS</div>
        <div className="mt-1 font-mono text-[9px] uppercase tracking-[0.18em] text-paper/40">Product data</div>
      </div>
    </Link>
  );
}

export function Layout() {
  const { session, logout, isInternal } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const [mobileOpen, setMobileOpen] = useState(false);

  const routeProjectId = location.pathname.match(/^\/projects\/([0-9a-f-]{36})/)?.[1];
  const storedProjectId = localStorage.getItem('catalogos.projectId');

  const { data: projects = [] } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
  });
  const { data: usage } = useQuery({
    queryKey: ['usage'],
    queryFn: () => api<UsageSummary>('/api/usage'),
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

  const closeMobile = () => setMobileOpen(false);

  const nav = (
    <div className="flex h-full flex-col">
      <div className="flex items-center justify-between px-4 pb-4 pt-5">
        <BrandMark />
        <button className="lg:hidden rounded-sm p-1 text-paper/60 hover:bg-paper/10" onClick={closeMobile} aria-label="Close menu">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="px-3">
        <label className="mb-1 block font-mono text-[9px] uppercase tracking-[0.16em] text-paper/35">Catalogue project</label>
        <div className="relative">
          <select
            aria-label="Select catalogue project"
            value={activeProject?.id ?? ''}
            onChange={(event) => {
              if (event.target.value) navigate(`/projects/${event.target.value}`);
            }}
            className="h-9 w-full cursor-pointer appearance-none rounded-sm border border-paper/15 bg-paper/[0.06] px-2.5 pr-8 text-[13px] font-medium text-paper outline-none hover:bg-paper/[0.09] focus:border-accent"
          >
            {projects.length === 0 && <option value="">No projects yet</option>}
            {projects.map((project) => (
              <option key={project.id} value={project.id} className="bg-ink text-paper">
                {project.name}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-paper/40" />
        </div>
        {activeProject && (
          <div className="mt-2 flex items-center gap-2 font-mono text-[10px] text-paper/40">
            <span>{activeProject.productCount} products</span>
            <span className="text-paper/20">/</span>
            <span>{activeProject.fileCount} files</span>
          </div>
        )}
      </div>

      <nav className="mt-5 flex-1 space-y-5 overflow-y-auto px-3 pb-4" onClick={closeMobile}>
        <div className="space-y-0.5">
          <div className="px-2.5 pb-1 font-mono text-[9px] uppercase tracking-[0.16em] text-paper/30">Catalogue</div>
          <NavItem to="/" icon={<LayoutDashboard className="h-4 w-4" />} label="Overview" end />
          <NavItem to={`${projectBase}/products`} icon={<Boxes className="h-4 w-4" />} label="Products" disabled={!activeProject} />
          <NavItem
            to={`${projectBase}/validation`}
            icon={<ClipboardCheck className="h-4 w-4" />}
            label="Validation"
            badge={dashboard?.criticalIssues ?? 0}
            disabled={!activeProject}
          />
          <NavItem to={`${projectBase}/classification`} icon={<Tags className="h-4 w-4" />} label="Classification" disabled={!activeProject} />
          <NavItem to={`${projectBase}/exports`} icon={<FileDown className="h-4 w-4" />} label="Exports" disabled={!activeProject} />
          <NavItem to="/categories" icon={<FolderTree className="h-4 w-4" />} label="Categories" />
        </div>

        <div className="space-y-0.5">
          <div className="px-2.5 pb-1 font-mono text-[9px] uppercase tracking-[0.16em] text-paper/30">Workspace</div>
          <NavItem to="/projects" icon={<FolderKanban className="h-4 w-4" />} label="All projects" end />
          <NavItem to="/onboarding" icon={<LifeBuoy className="h-4 w-4" />} label="Managed onboarding" />
          <NavItem to="/settings" icon={<Settings className="h-4 w-4" />} label="Settings & team" />
          {isInternal && (
            <NavItem to="/internal" icon={<ScanSearch className="h-4 w-4" />} label="Onboarding desk" />
          )}
        </div>
      </nav>

      <div className="border-t border-paper/10 p-3">
        {usage && (
          <div className="mb-3 rounded-sm border border-paper/10 bg-paper/[0.04] px-3 py-2.5">
            <div className="flex items-center justify-between">
              <span className="font-mono text-[9px] uppercase tracking-[0.14em] text-paper/40">{usage.subscription.plan}</span>
              <span className="font-mono text-[10px] text-paper/50">
                {usage.subscription.productsUsed}/{usage.subscription.productLimit}
              </span>
            </div>
            <div className="mt-2 h-1 overflow-hidden rounded-full bg-paper/10">
              <div
                className="h-full rounded-full bg-accent"
                style={{ width: `${Math.min(100, (usage.subscription.productsUsed / Math.max(1, usage.subscription.productLimit)) * 100)}%` }}
              />
            </div>
            <Link to="/settings" className="mt-2 flex items-center gap-1 text-[10px] text-paper/40 hover:text-paper/70">
              <ArrowLeftRight className="h-3 w-3" /> Usage and plan
            </Link>
          </div>
        )}
        <div className="flex items-center gap-2.5 px-1">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm bg-paper/10 font-mono text-[11px] text-paper">
            {initials(session?.user.fullName ?? 'U')}
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[12px] font-medium text-paper">{session?.user.fullName}</div>
            <div className="truncate text-[10px] text-paper/40">{session?.organization.name}</div>
          </div>
          <button
            onClick={() => {
              logout();
            }}
            className="rounded-sm p-1.5 text-paper/40 hover:bg-paper/10 hover:text-paper"
            title="Demo mode — sign out disabled"
            aria-label="Sign out"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div className="min-h-screen">
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-[252px] bg-ink lg:block">{nav}</aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-40 lg:hidden">
          <div className="absolute inset-0 bg-ink/50 backdrop-blur-sm" onClick={closeMobile} />
          <aside className="absolute inset-y-0 left-0 w-[280px] bg-ink shadow-pop">{nav}</aside>
        </div>
      )}

      <div className="lg:pl-[252px]">
        <header className="sticky top-0 z-20 border-b border-line bg-paper/85 backdrop-blur">
          <div className="flex h-[52px] items-center justify-between gap-4 px-4 py-2.5 sm:px-8">
            <div className="flex min-w-0 items-center gap-3">
              <button className="rounded-sm p-1.5 text-ink-soft hover:bg-ink/5 lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open menu">
                <Menu className="h-5 w-5" />
              </button>
              <div className="hidden items-center gap-2 text-xs text-muted sm:flex">
                <span className="font-medium text-ink-soft">{session?.organization.name}</span>
                <span className="text-line-strong">/</span>
                <span className="truncate">{activeProject?.name ?? 'Workspace'}</span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Badge tone="accent" className="hidden font-mono text-[10px] sm:inline-flex">
                Interactive Demo
              </Badge>
              <Badge tone="neutral" className="hidden font-mono uppercase sm:inline-flex">
                {session?.role}
              </Badge>
              <Link to={activeProject ? `${projectBase}/products` : '/projects'}>
                <Button variant="secondary" size="sm" icon={<Plus className="h-3.5 w-3.5" />}>
                  Add products
                </Button>
              </Link>
              <Link to="/onboarding" className="hidden sm:block">
                <Button variant="ghost" size="sm" icon={<Users className="h-3.5 w-3.5" />}>
                  Get help
                </Button>
              </Link>
            </div>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1560px] px-4 py-6 sm:px-8 sm:py-8">
          <Outlet />
        </main>
      </div>
    </div>
  );
}
