import {
  forwardRef,
  useEffect,
  useRef,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { AlertTriangle, Check, Info, Loader2, X } from 'lucide-react';
import { cn } from '@/lib/format';

// ---------------------------------------------------------------------------
// Button
// ---------------------------------------------------------------------------
type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'dark' | 'link';
type ButtonSize = 'sm' | 'md' | 'lg' | 'icon';

const buttonVariants: Record<ButtonVariant, string> = {
  primary:
    'bg-accent text-white border border-accent hover:bg-accent-dark hover:border-accent-dark disabled:bg-accent/50 disabled:border-accent/40',
  secondary:
    'bg-surface text-ink border border-line hover:border-line-strong hover:bg-hover disabled:text-muted disabled:bg-subtle',
  ghost: 'bg-transparent text-ink-soft border border-transparent hover:bg-hover hover:text-ink',
  danger: 'bg-danger text-white border border-danger hover:bg-danger/90 disabled:bg-danger/50',
  dark: 'bg-accent text-white border border-accent hover:bg-accent-dark hover:border-accent-dark disabled:bg-accent/50',
  link: 'bg-transparent text-accent border border-transparent hover:underline p-0 h-auto',
};

const buttonSizes: Record<ButtonSize, string> = {
  sm: 'h-8 px-2.5 text-[13px] gap-1.5',
  md: 'h-8 px-3 text-[13px] gap-1.5',
  lg: 'h-9 px-4 text-[13px] gap-2',
  icon: 'h-8 w-8 p-0 justify-center',
};

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant = 'secondary', size = 'md', loading, icon, children, disabled, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cn(
        'inline-flex select-none items-center justify-center rounded-md font-medium transition-colors duration-150 disabled:cursor-not-allowed',
        variant !== 'link' && 'whitespace-nowrap',
        buttonVariants[variant],
        buttonSizes[size],
        className,
      )}
      {...props}
    >
      {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : icon}
      {children}
    </button>
  );
});

// ---------------------------------------------------------------------------
// Form fields
// ---------------------------------------------------------------------------
export function Field({
  label,
  hint,
  error,
  required,
  className,
  children,
  htmlFor,
}: {
  label: string;
  hint?: string;
  error?: string | null;
  required?: boolean;
  className?: string;
  children: ReactNode;
  htmlFor?: string;
}) {
  return (
    <div className={cn('space-y-1.5', className)}>
      <label htmlFor={htmlFor} className="flex items-center gap-1 text-[13px] font-medium text-ink-soft">
        {label}
        {required && <span className="text-accent">*</span>}
      </label>
      {children}
      {error ? (
        <p className="flex items-start gap-1 text-2xs text-danger">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
          {error}
        </p>
      ) : hint ? (
        <p className="text-2xs text-muted">{hint}</p>
      ) : null}
    </div>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function Input(
  { className, ...props },
  ref,
) {
  return <input ref={ref} className={cn('field h-9', className)} {...props} />;
});

export const Textarea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement>>(function Textarea(
  { className, ...props },
  ref,
) {
  return <textarea ref={ref} className={cn('field min-h-[80px] resize-y', className)} {...props} />;
});

export const Select = forwardRef<HTMLSelectElement, SelectHTMLAttributes<HTMLSelectElement>>(function Select(
  { className, children, ...props },
  ref,
) {
  return (
    <select ref={ref} className={cn('field h-9 cursor-pointer pr-8', className)} {...props}>
      {children}
    </select>
  );
});

// ---------------------------------------------------------------------------
// Badges and status
// ---------------------------------------------------------------------------
type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';

const toneStyles: Record<Tone, string> = {
  neutral: 'bg-ink/[0.045] text-ink-soft border-line',
  accent: 'bg-accent-soft text-accent-dark border-accent/20',
  success: 'bg-signal-soft text-signal border-signal/20',
  warning: 'bg-warn-soft text-warn border-warn/25',
  danger: 'bg-danger-soft text-danger border-danger/20',
  info: 'bg-info-soft text-info border-info/20',
};

export function Badge({
  children,
  tone = 'neutral',
  className,
  dot,
}: {
  children: ReactNode;
  tone?: Tone;
  className?: string;
  dot?: boolean;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-sm border px-1.5 py-0.5 text-2xs font-medium leading-4',
        toneStyles[tone],
        className,
      )}
    >
      {dot && <span className="h-1.5 w-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

export function statusTone(status: string): Tone {
  switch (status) {
    case 'approved':
    case 'succeeded':
    case 'completed':
    case 'processed':
    case 'complete':
      return 'success';
    case 'needs_review':
    case 'failed':
    case 'blocked':
    case 'rejected':
      return 'danger';
    case 'running':
    case 'processing':
    case 'in_progress':
    case 'suggested':
      return 'accent';
    case 'queued':
    case 'pending':
    case 'uploaded':
      return 'warning';
    default:
      return 'neutral';
  }
}

export function StatusPill({ status, className }: { status: string; className?: string }) {
  const label =
    status === 'needs_review'
      ? 'Needs review'
      : status === 'in_progress'
        ? 'In progress'
        : status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ');
  const tone = statusTone(status);
  const dotColor =
    tone === 'success'
      ? 'bg-signal'
      : tone === 'danger'
        ? 'bg-danger'
        : tone === 'warning'
          ? 'bg-warn'
          : tone === 'accent'
            ? 'bg-accent'
            : 'bg-muted';
  return (
    <span className={cn('inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-[#374151]', className)}>
      <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dotColor)} />
      <span>{label}</span>
    </span>
  );
}

export function SeverityBadge({ severity }: { severity: string }) {
  const tone = severity === 'critical' ? 'danger' : severity === 'warning' ? 'warning' : 'info';
  return (
    <Badge tone={tone} className="capitalize">
      {severity}
    </Badge>
  );
}

// ---------------------------------------------------------------------------
// Containers
// ---------------------------------------------------------------------------
export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('rounded-md border border-line bg-surface', className)}>{children}</div>;
}

export function CardHeader({
  title,
  description,
  actions,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
  monoLabel?: string;
}) {
  return (
    <div className={cn('flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3', className)}>
      <div className="min-w-0">
        <div className="text-sm font-semibold text-ink">{title}</div>
        {description && <div className="mt-0.5 text-xs text-muted">{description}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Progress({ value, tone = 'accent', className }: { value: number; tone?: 'accent' | 'success' | 'danger'; className?: string }) {
  const color = tone === 'success' ? 'bg-signal' : tone === 'danger' ? 'bg-danger' : 'bg-accent';
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-ink/[0.07]', className)}>
      <div className={cn('h-full rounded-full transition-[width] duration-500', color)} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
  className,
}: {
  icon?: ReactNode;
  title: string;
  description?: string;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn('flex flex-col items-center justify-center px-6 py-14 text-center', className)}>
      {icon && <div className="mb-3 flex h-10 w-10 items-center justify-center rounded-md border border-line bg-paper text-muted">{icon}</div>}
      <h3 className="text-sm font-semibold text-ink">{title}</h3>
      {description && <p className="mt-1 max-w-sm text-2xs leading-5 text-muted">{description}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------
export function Modal({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  width = 'md',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  width?: 'sm' | 'md' | 'lg' | 'xl';
}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    document.body.style.overflow = 'hidden';
    const focusable = ref.current?.querySelector<HTMLElement>('input, textarea, select, button');
    focusable?.focus();
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = '';
    };
  }, [open, onClose]);

  if (!open) return null;

  const widths = { sm: 'max-w-sm', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' };

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-ink/35 px-4 py-10 backdrop-blur-[2px]">
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn('w-full animate-fade-up rounded-lg border border-line bg-surface shadow-pop', widths[width])}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-ink">{title}</h2>
            {description && <p className="mt-1 text-xs leading-5 text-muted">{description}</p>}
          </div>
          <button onClick={onClose} className="rounded-sm p-1 text-muted hover:bg-ink/5 hover:text-ink" aria-label="Close dialog">
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-line bg-paper/60 px-5 py-3">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'danger',
  loading,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'primary' | 'dark';
  loading?: boolean;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      width="sm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={loading}>
            {cancelLabel}
          </Button>
          <Button variant={tone} onClick={onConfirm} loading={loading}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      <p className="text-xs leading-5 text-muted">
        This action is recorded in the workspace audit log. You can review it later under Settings → Audit log.
      </p>
    </Modal>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <Loader2 className={cn('h-4 w-4 animate-spin text-muted', className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('skeleton h-4 w-full', className)} />;
}

export function Callout({
  tone = 'info',
  title,
  children,
  className,
}: {
  tone?: 'info' | 'warning' | 'danger' | 'success';
  title: string;
  children?: ReactNode;
  className?: string;
}) {
  const styles = {
    info: 'border-info/20 bg-info-soft text-info',
    warning: 'border-warn/25 bg-warn-soft text-warn',
    danger: 'border-danger/20 bg-danger-soft text-danger',
    success: 'border-signal/20 bg-signal-soft text-signal',
  };
  const Icon = tone === 'success' ? Check : tone === 'info' ? Info : AlertTriangle;
  return (
    <div className={cn('flex gap-2.5 rounded-md border px-3.5 py-3', styles[tone], className)}>
      <Icon className="mt-0.5 h-4 w-4 shrink-0" />
      <div className="min-w-0 text-xs leading-5">
        <div className="font-semibold">{title}</div>
        {children && <div className="mt-0.5 text-ink-soft">{children}</div>}
      </div>
    </div>
  );
}

export function Tabs<T extends string>({
  tabs,
  value,
  onChange,
  className,
}: {
  tabs: { value: T; label: string; count?: number }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div className={cn('flex h-10 gap-1 overflow-x-auto overflow-y-hidden border-b border-line', className)}>
      {tabs.map((tab) => (
        <button
          key={tab.value}
          onClick={() => onChange(tab.value)}
          className={cn(
            'relative flex items-center gap-1.5 whitespace-nowrap border-b-2 px-3 text-[13px] font-medium transition-colors',
            value === tab.value
              ? 'border-accent text-ink'
              : 'border-transparent text-muted hover:text-ink',
          )}
        >
          {tab.label}
          {tab.count !== undefined && (
            <span className={cn('text-xs tabular-nums', value === tab.value ? 'text-accent' : 'text-muted')}>
              {tab.count}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

export function Pagination({
  page,
  pageSize,
  total,
  onPage,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPage: (page: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(total, page * pageSize);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs text-muted">
      <span className="font-mono text-2xs">
        {from}–{to} of {total}
      </span>
      <div className="flex items-center gap-1">
        <Button size="sm" variant="secondary" onClick={() => onPage(page - 1)} disabled={page <= 1}>
          Previous
        </Button>
        <span className="px-2 font-mono text-2xs">
          {page} / {pages}
        </span>
        <Button size="sm" variant="secondary" onClick={() => onPage(page + 1)} disabled={page >= pages}>
          Next
        </Button>
      </div>
    </div>
  );
}

export function PageHeader({
  title,
  description,
  actions,
  meta,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  meta?: ReactNode;
}) {
  return (
    <div className="mb-4 flex min-h-[52px] flex-wrap items-center justify-between gap-4 border-b border-line pb-3.5">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <h1 className="text-[18px] font-semibold leading-tight tracking-[-0.02em] text-ink">{title}</h1>
          {meta && <div className="flex flex-wrap items-center gap-2">{meta}</div>}
        </div>
        {description && <p className="mt-1 max-w-2xl text-[13px] leading-5 text-muted">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export interface StatBarItem {
  label: string;
  value: ReactNode;
  sublabel?: ReactNode;
  to?: string;
  onClick?: () => void;
  dotTone?: 'accent' | 'success' | 'warning' | 'danger';
  tone?: 'default' | 'accent' | 'success' | 'warning' | 'danger';
  active?: boolean;
}

export function StatBar({ items, className }: { items: StatBarItem[]; className?: string }) {
  const dotClass = (tone: StatBarItem['dotTone']) => {
    switch (tone) {
      case 'accent':
        return 'bg-accent';
      case 'success':
        return 'bg-signal';
      case 'warning':
        return 'bg-warn';
      case 'danger':
        return 'bg-danger';
      default:
        return null;
    }
  };

  return (
    <div
      className={cn(
        'grid divide-y divide-line border-b border-line sm:grid-cols-2 sm:divide-x sm:divide-y-0 xl:grid-cols-4',
        className,
      )}
    >
      {items.map((item, idx) => {
        const dot = dotClass(item.dotTone);
        const inner = (
          <>
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted">
              {dot && <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', dot)} />}
              <span>{item.label}</span>
            </div>
            <div className="mt-1.5 text-2xl font-semibold leading-none tracking-[-0.02em] text-ink tabular-nums">
              {item.value}
            </div>
            {item.sublabel && <div className="mt-1.5 text-xs text-muted tabular-nums">{item.sublabel}</div>}
          </>
        );
        const cellClass = cn(
          'block py-3.5 text-left transition-colors',
          idx === 0 ? 'sm:pr-5' : 'sm:px-5',
          (item.to || item.onClick) && 'hover:bg-subtle/70',
          item.active && 'bg-subtle',
        );
        if (item.to) {
          return (
            <Link key={item.label} to={item.to} className={cellClass}>
              {inner}
            </Link>
          );
        }
        if (item.onClick) {
          return (
            <button key={item.label} type="button" onClick={item.onClick} className={cellClass}>
              {inner}
            </button>
          );
        }
        return (
          <div key={item.label} className={cellClass}>
            {inner}
          </div>
        );
      })}
    </div>
  );
}
