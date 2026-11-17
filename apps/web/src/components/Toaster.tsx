import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { dismissToast, subscribeToasts, type Toast } from '@/lib/toast';
import { cn } from '@/lib/format';

export function Toaster() {
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => subscribeToasts(setToasts), []);

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col gap-2">
      {toasts.map((toast) => {
        const Icon = toast.tone === 'success' ? CheckCircle2 : toast.tone === 'error' ? AlertTriangle : Info;
        return (
          <div
            key={toast.id}
            role="status"
            className={cn(
              'pointer-events-auto flex animate-fade-up items-start gap-3 rounded-md border bg-surface px-4 py-3 shadow-pop',
              toast.tone === 'error' ? 'border-danger/30' : toast.tone === 'success' ? 'border-signal/30' : 'border-line',
            )}
          >
            <Icon
              className={cn(
                'mt-0.5 h-4 w-4 shrink-0',
                toast.tone === 'success' ? 'text-signal' : toast.tone === 'error' ? 'text-danger' : 'text-info',
              )}
            />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-semibold leading-5 text-ink">{toast.title}</div>
              {toast.description && <div className="mt-0.5 text-2xs leading-4 text-muted">{toast.description}</div>}
            </div>
            <button onClick={() => dismissToast(toast.id)} className="rounded-sm p-0.5 text-muted hover:bg-ink/5" aria-label="Dismiss">
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
