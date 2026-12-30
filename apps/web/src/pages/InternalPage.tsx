import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowRight, Building2, Search, Users, Wrench } from 'lucide-react';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import type { InternalCustomer } from '@/lib/types';
import { Badge, Button, Card, CardHeader, EmptyState, Input, PageHeader, Skeleton } from '@/components/ui';

export default function InternalPage() {
  const [search, setSearch] = useState('');

  const { data: customers = [], isLoading } = useQuery({
    queryKey: ['internal-overview'],
    queryFn: () => api<InternalCustomer[]>('/api/internal/overview'),
    refetchInterval: 30_000,
  });

  const filtered = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return customers;
    return customers.filter(
      (customer) =>
        customer.name.toLowerCase().includes(term) ||
        customer.slug.toLowerCase().includes(term) ||
        (customer.industry ?? '').toLowerCase().includes(term),
    );
  }, [customers, search]);

  const totals = customers.reduce(
    (acc, customer) => {
      acc.products += customer.productCount;
      acc.files += customer.fileCount;
      acc.issues += customer.openIssues;
      acc.tasks += customer.openTasks;
      return acc;
    },
    { products: 0, files: 0, issues: 0, tasks: 0 },
  );

  return (
    <div>
      <PageHeader
        eyebrow="Internal · CatalogOS onboarding"
        title="Onboarding desk"
        description="Every customer workspace, its data readiness and the onboarding tasks assigned to specialists. This area is restricted to CatalogOS staff."
        meta={
          <>
            <Badge tone="accent" dot>
              Internal only
            </Badge>
            <span className="font-mono text-2xs text-muted">{customers.length} customer workspaces</span>
          </>
        }
      />

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          { label: 'Customers', value: customers.length, detail: 'workspaces on the platform', icon: Building2 },
          { label: 'Products managed', value: totals.products, detail: `${totals.files} source files`, icon: Users },
          { label: 'Open issues', value: totals.issues, detail: 'across all customers', icon: AlertTriangle },
          { label: 'Open tasks', value: totals.tasks, detail: 'onboarding work in flight', icon: Wrench },
        ].map((tile) => (
          <Card key={tile.label} className="flex items-start justify-between gap-3 p-4">
            <div>
              <div className="label-mono">{tile.label}</div>
              <div className="mt-2 font-mono text-2xl leading-none text-ink">{tile.value}</div>
              <div className="mt-1.5 text-2xs text-muted">{tile.detail}</div>
            </div>
            <span className="flex h-7 w-7 items-center justify-center rounded-sm border border-line bg-paper text-muted">
              <tile.icon className="h-3.5 w-3.5" />
            </span>
          </Card>
        ))}
      </div>

      <Card className="mt-3">
        <CardHeader
          monoLabel="Portfolio"
          title="Customer workspaces"
          description="Sorted by newest. Open a workspace to review files, issues and onboarding tasks."
          actions={
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search customers…"
                className="h-8 w-[220px] pl-8 text-[13px]"
                aria-label="Search customers"
              />
            </div>
          }
        />
        {isLoading ? (
          <div className="space-y-2 p-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <Skeleton key={index} className="h-10" />
            ))}
          </div>
        ) : filtered.length === 0 ? (
          <EmptyState
            icon={<Building2 className="h-5 w-5" />}
            title={search ? 'No customers match this search' : 'No customer workspaces yet'}
            description={search ? 'Try a different name, slug or industry.' : 'Customer workspaces appear here after registration.'}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-left">
              <thead>
                <tr className="border-b border-line bg-paper/60">
                  {['Customer', 'Plan', 'Products', 'Files', 'Open issues', 'Open tasks', 'Specialist', 'Created', ''].map((heading) => (
                    <th key={heading} className="px-4 py-2 font-mono text-[10px] uppercase tracking-[0.12em] text-muted">
                      {heading}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {filtered.map((customer) => (
                  <tr key={customer.id} className="group hover:bg-paper/50">
                    <td className="px-4 py-3">
                      <Link to={`/internal/${customer.id}`} className="text-[13px] font-medium text-ink hover:text-accent">
                        {customer.name}
                      </Link>
                      <div className="font-mono text-[10px] text-muted">
                        {customer.slug}
                        {customer.country ? ` · ${customer.country}` : ''}
                      </div>
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone="neutral" className="capitalize">
                        {customer.plan}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 font-mono text-2xs text-ink-soft">{customer.productCount}</td>
                    <td className="px-4 py-3 font-mono text-2xs text-muted">{customer.fileCount}</td>
                    <td className="px-4 py-3">
                      <span className={customer.openIssues > 0 ? 'font-mono text-2xs text-danger' : 'font-mono text-2xs text-signal'}>{customer.openIssues}</span>
                    </td>
                    <td className="px-4 py-3">
                      <span className={customer.openTasks > 0 ? 'font-mono text-2xs text-warn' : 'font-mono text-2xs text-muted'}>{customer.openTasks}</span>
                    </td>
                    <td className="max-w-[180px] truncate px-4 py-3 text-2xs text-muted">{customer.specialists ?? 'Unassigned'}</td>
                    <td className="whitespace-nowrap px-4 py-3 text-2xs text-muted">{formatDate(customer.createdAt)}</td>
                    <td className="px-4 py-3 text-right">
                      <Link to={`/internal/${customer.id}`} aria-label={`Open ${customer.name}`} className="text-muted hover:text-accent">
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
