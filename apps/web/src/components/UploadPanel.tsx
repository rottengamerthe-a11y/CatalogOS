import { useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, FileSpreadsheet, FileText, FileUp, UploadCloud, X } from 'lucide-react';
import type { UploadedFile } from '@catalogos/shared';
import { uploadWithProgress } from '@/lib/api';
import { cn, formatBytes } from '@/lib/format';
import { toast } from '@/lib/toast';
import { Button } from './ui';

const ACCEPT = '.pdf,.xlsx,.xls,.csv';
const SUPPORTED = ['pdf', 'xlsx', 'xls', 'csv'];
const MAX_MB = 50;

export function UploadPanel({ projectId, compact = false }: { projectId: string; compact?: boolean }) {
  const queryClient = useQueryClient();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [selected, setSelected] = useState<File[]>([]);
  const [rejected, setRejected] = useState<{ fileName: string; reason: string }[]>([]);
  const [progress, setProgress] = useState(0);

  const upload = useMutation({
    mutationFn: async (files: File[]) => {
      const form = new FormData();
      for (const file of files) form.append('files', file);
      setProgress(0);
      return uploadWithProgress<{ files: UploadedFile[]; rejected: { fileName: string; reason: string }[] }>(
        `/api/projects/${projectId}/files`,
        form,
        (event) => setProgress(event.percent),
      );
    },
    onSuccess: (result) => {
      setSelected([]);
      setRejected(result.rejected ?? []);
      if (result.files.length > 0) {
        toast.success(
          `${result.files.length} file${result.files.length === 1 ? '' : 's'} uploaded`,
          'Document processing is running in the background. Status updates automatically.',
        );
      }
      queryClient.invalidateQueries({ queryKey: ['files', projectId] });
      queryClient.invalidateQueries({ queryKey: ['jobs', projectId] });
      queryClient.invalidateQueries({ queryKey: ['project', projectId] });
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['usage'] });
    },
    onError: (error: Error) => toast.error('Upload failed', error.message),
    onSettled: () => setProgress(0),
  });

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const next: File[] = [];
    const problems: { fileName: string; reason: string }[] = [];
    for (const file of Array.from(list)) {
      const extension = file.name.split('.').pop()?.toLowerCase() ?? '';
      if (!SUPPORTED.includes(extension)) {
        problems.push({ fileName: file.name, reason: `Unsupported .${extension} file` });
        continue;
      }
      if (file.size > MAX_MB * 1024 * 1024) {
        problems.push({ fileName: file.name, reason: `Larger than ${MAX_MB} MB` });
        continue;
      }
      if (file.size === 0) {
        problems.push({ fileName: file.name, reason: 'File is empty' });
        continue;
      }
      next.push(file);
    }
    setRejected(problems);
    setSelected((prev) => [...prev, ...next].slice(0, 25));
  };

  return (
    <div>
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => {
          event.preventDefault();
          setDragging(false);
          addFiles(event.dataTransfer.files);
        }}
        className={cn(
          'relative flex flex-col items-center justify-center rounded-md border border-dashed text-center transition-colors',
          compact ? 'px-4 py-6' : 'px-6 py-9',
          dragging ? 'border-accent bg-accent-soft/50' : 'border-line-strong bg-surface/70 hover:border-ink/30',
        )}
      >
        <input
          ref={inputRef}
          type="file"
          multiple
          accept={ACCEPT}
          className="absolute inset-0 cursor-pointer opacity-0"
          onChange={(event) => {
            addFiles(event.target.files);
            event.target.value = '';
          }}
          aria-label="Upload catalogue files"
        />
        <div className="mb-2 flex h-9 w-9 items-center justify-center rounded-md border border-line bg-surface text-muted">
          <UploadCloud className="h-4.5 w-4.5" />
        </div>
        <div className="text-[13px] font-medium text-ink">
          Drop catalogue files here, or <span className="text-accent underline decoration-accent/30 underline-offset-2">browse</span>
        </div>
        <div className="mt-1 text-2xs text-muted">PDF, XLSX, XLS or CSV · up to {MAX_MB} MB per file · 25 files at a time</div>
      </div>

      {selected.length > 0 && (
        <div className="mt-3 rounded-md border border-line bg-surface">
          <div className="flex items-center justify-between border-b border-line px-3 py-2">
            <div className="label-mono">{selected.length} file{selected.length === 1 ? '' : 's'} ready</div>
            <button className="text-2xs text-muted hover:text-ink" onClick={() => setSelected([])}>
              Clear
            </button>
          </div>
          <ul className="divide-y divide-line">
            {selected.map((file) => (
              <li key={`${file.name}-${file.size}`} className="flex items-center gap-2.5 px-3 py-2">
                {file.name.endsWith('.pdf') ? (
                  <FileText className="h-4 w-4 shrink-0 text-muted" />
                ) : (
                  <FileSpreadsheet className="h-4 w-4 shrink-0 text-muted" />
                )}
                <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{file.name}</span>
                <span className="font-mono text-2xs text-muted">{formatBytes(file.size)}</span>
                <button
                  className="rounded-sm p-0.5 text-muted hover:bg-ink/5 hover:text-ink"
                  onClick={() => setSelected((prev) => prev.filter((f) => f !== file))}
                  aria-label={`Remove ${file.name}`}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between border-t border-line px-3 py-2">
            <span className="text-2xs text-muted">Original files are stored unchanged for traceability.</span>
            <Button
              variant="dark"
              size="sm"
              loading={upload.isPending}
              icon={<FileUp className="h-3.5 w-3.5" />}
              onClick={() => upload.mutate(selected)}
            >
              Upload and process
            </Button>
          </div>
          {upload.isPending && (
            <div className="border-t border-line px-3 py-2">
              <div className="h-1 overflow-hidden rounded-full bg-ink/[0.07]">
                <div className="h-full bg-accent transition-[width]" style={{ width: `${progress}%` }} />
              </div>
              <div className="mt-1 font-mono text-[10px] text-muted">Uploading · {progress}%</div>
            </div>
          )}
        </div>
      )}

      {rejected.length > 0 && (
        <div className="mt-3 rounded-md border border-danger/20 bg-danger-soft px-3 py-2.5">
          <div className="flex items-center gap-1.5 text-2xs font-semibold text-danger">
            <AlertTriangle className="h-3.5 w-3.5" /> {rejected.length} file{rejected.length === 1 ? '' : 's'} could not be queued
          </div>
          <ul className="mt-1 space-y-0.5 text-2xs text-ink-soft">
            {rejected.map((item) => (
              <li key={item.fileName}>
                <span className="font-mono">{item.fileName}</span> — {item.reason}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
