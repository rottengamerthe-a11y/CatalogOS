import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, ShieldCheck, Workflow } from 'lucide-react';

export function AuthShell({
  title,
  subtitle,
  children,
  footer,
}: {
  title: string;
  subtitle: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="grid min-h-screen lg:grid-cols-[1.05fr_1fr]">
      <aside className="relative hidden overflow-hidden bg-ink px-12 py-10 text-paper lg:flex lg:flex-col">
        <div className="rule-grid pointer-events-none absolute inset-0 opacity-[0.35]" />
        <div className="relative flex items-center gap-3">
          <svg viewBox="0 0 32 32" className="h-8 w-8" aria-hidden>
            <rect width="32" height="32" rx="6" fill="#FFFFFF" />
            <rect x="7" y="8" width="12" height="3.5" rx="1" fill="#111827" />
            <rect x="7" y="14.25" width="18" height="3.5" rx="1" fill="#111827" />
            <rect x="7" y="20.5" width="14" height="3.5" rx="1" fill="#1D4ED8" />
          </svg>
          <div>
            <div className="text-base font-semibold tracking-[-0.02em]">CatalogOS</div>
            <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-paper/40">Product data operations</div>
          </div>
        </div>

        <div className="relative mt-auto max-w-xl">
          <div className="mb-5 font-mono text-[10px] uppercase tracking-[0.2em] text-accent">Manufacturer catalogue infrastructure</div>
          <h1 className="text-[40px] font-semibold leading-[1.06] tracking-[-0.035em]">
            Fragmented documentation in.
            <br />
            Distributor-ready data out.
          </h1>
          <p className="mt-5 max-w-md text-[13px] leading-6 text-paper/55">
            CatalogOS extracts, validates and standardises electrical component data from spreadsheets, PDFs and
            brochures — without inventing a single specification.
          </p>

          <div className="mt-10 grid gap-3">
            <Feature icon={<Workflow className="h-4 w-4" />} title="Every value keeps its source" detail="Sheet, cell or PDF page retained for each extracted field." />
            <Feature icon={<ShieldCheck className="h-4 w-4" />} title="Missing stays missing" detail="Deterministic rules and human approval gate every export." />
            <Feature icon={<CheckCircle2 className="h-4 w-4" />} title="ETIM-assisted classification" detail="Suggestions with mapping confidence and required-attribute gaps." />
          </div>

          <div className="mt-10 rounded-md border border-paper/10 bg-paper/[0.04] p-4">
            <div className="mb-3 flex items-center justify-between font-mono text-[9px] uppercase tracking-[0.16em] text-paper/35">
              <span>Record · NK-MCB-1P-16</span>
              <span className="text-accent">Source linked</span>
            </div>
            <div className="space-y-2 text-[12px]">
              <SpecRow label="Rated current" value="16 A" source="F4 · circuit-breakers.xlsx" />
              <SpecRow label="Breaking capacity" value="6 kA" source="I4 · circuit-breakers.xlsx" />
              <SpecRow label="Protection rating" value="IP20" source="K4 · circuit-breakers.xlsx" />
            </div>
          </div>
        </div>

        <div className="relative mt-10 flex items-center justify-between font-mono text-[10px] uppercase tracking-[0.14em] text-paper/30">
          <span>SaaS + managed onboarding</span>
          <span>Electrical components</span>
        </div>
      </aside>

      <main className="flex flex-col justify-center px-6 py-12 sm:px-12 lg:px-16">
        <div className="mx-auto w-full max-w-[400px]">
          <div className="mb-8 lg:hidden">
            <div className="flex items-center gap-2.5">
              <svg viewBox="0 0 32 32" className="h-7 w-7" aria-hidden>
                <rect width="32" height="32" rx="6" fill="#111827" />
                <rect x="7" y="8" width="12" height="3.5" rx="1" fill="#FFFFFF" />
                <rect x="7" y="14.25" width="18" height="3.5" rx="1" fill="#FFFFFF" />
                <rect x="7" y="20.5" width="14" height="3.5" rx="1" fill="#1D4ED8" />
              </svg>
              <span className="text-base font-semibold">CatalogOS</span>
            </div>
          </div>
          <div className="label-mono mb-2">Workspace access</div>
          <h2 className="text-[26px] font-semibold tracking-[-0.03em] text-ink">{title}</h2>
          <p className="mt-1.5 text-[13px] leading-5 text-muted">{subtitle}</p>
          <div className="mt-7">{children}</div>
          {footer && <div className="mt-6 text-[13px] text-muted">{footer}</div>}
          <div className="mt-10 border-t border-line pt-4 text-[11px] leading-5 text-muted">
            By continuing you agree that extracted technical data remains subject to your own review and approval.
            <Link to="/login" className="ml-1 text-ink-soft underline decoration-line-strong underline-offset-2 hover:text-ink">
              Security
            </Link>
          </div>
        </div>
      </main>
    </div>
  );
}

function Feature({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <div className="flex gap-3">
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm border border-paper/15 text-accent">{icon}</div>
      <div>
        <div className="text-[13px] font-medium text-paper/90">{title}</div>
        <div className="text-[11px] leading-5 text-paper/40">{detail}</div>
      </div>
    </div>
  );
}

function SpecRow({ label, value, source }: { label: string; value: string; source: string }) {
  return (
    <div className="flex items-center gap-3 border-b border-paper/[0.07] pb-2 last:border-0 last:pb-0">
      <span className="w-32 shrink-0 text-paper/40">{label}</span>
      <span className="font-mono text-paper/90">{value}</span>
      <span className="ml-auto truncate font-mono text-[9px] text-paper/30">{source}</span>
    </div>
  );
}
