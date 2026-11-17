import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, FolderKanban, Plus } from 'lucide-react';
import type { CatalogueProject } from '@catalogos/shared';
import { api } from '@/lib/api';
import { formatDate } from '@/lib/format';
import { toast } from '@/lib/toast';
import { Badge, Button, Card, EmptyState, Field, Input, Modal, PageHeader, Skeleton, Textarea } from '@/components/ui';

export default function ProjectsPage() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const { data: projects, isLoading } = useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
  });

  const create = useMutation({
    mutationFn: () => api<CatalogueProject>('/api/projects', { method: 'POST', body: { name, description: description || null } }),
    onSuccess: (project) => {
      toast.success('Catalogue project created', 'Upload the first source file to begin extraction.');
      queryClient.invalidateQueries({ queryKey: ['projects'] });
      setOpen(false);
      setName('');
      setDescription('');
      localStorage.setItem('catalogos.projectId', project.id);
      window.location.href = `/projects/${project.id}`;
    },
    onError: (error: Error) => toast.error('Could not create project', error.message),
  });

  return (
    <div>
      <PageHeader
        eyebrow="Workspace"
        title="Catalogue projects"
        description="A project groups the source documents, products and exports for one catalogue initiative. Products never leak between projects or organizations."
        actions={
          <Button variant="dark" icon={<Plus className="h-4 w-4" />} onClick={() => setOpen(true)}>
            New project
          </Button>
        }
      />

      {isLoading ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-[168px]" />
          ))}
        </div>
      ) : (projects?.length ?? 0) === 0 ? (
        <Card>
          <EmptyState
            icon={<FolderKanban className="h-5 w-5" />}
            title="Create your first catalogue project"
            description="Start with the spreadsheet or datasheet collection you already send to distributors."
            action={
              <Button variant="dark" icon={<Plus className="h-4 w-4" />} onClick={() => setOpen(true)}>
                New catalogue project
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {projects!.map((project) => (
            <Link
              key={project.id}
              to={`/projects/${project.id}`}
              onClick={() => localStorage.setItem('catalogos.projectId', project.id)}
              className="group flex flex-col rounded-md border border-line bg-surface p-4 shadow-card transition-colors hover:border-ink/30"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex h-8 w-8 items-center justify-center rounded-sm border border-line bg-paper text-muted">
                  <FolderKanban className="h-4 w-4" />
                </div>
                <Badge tone={project.status === 'active' ? 'success' : 'neutral'} dot>
                  {project.status}
                </Badge>
              </div>
              <h2 className="mt-3 text-[15px] font-semibold leading-snug text-ink group-hover:text-accent-dark">{project.name}</h2>
              <p className="mt-1 line-clamp-2 min-h-[32px] text-2xs leading-4 text-muted">{project.description ?? 'No description'}</p>
              <div className="mt-4 grid grid-cols-2 gap-2 border-t border-line pt-3">
                <div>
                  <div className="label-mono">Products</div>
                  <div className="font-mono text-sm text-ink">{project.productCount}</div>
                </div>
                <div>
                  <div className="label-mono">Source files</div>
                  <div className="font-mono text-sm text-ink">{project.fileCount}</div>
                </div>
              </div>
              <div className="mt-3 flex items-center justify-between text-2xs text-muted">
                <span>Updated {formatDate(project.updatedAt)}</span>
                <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5 group-hover:text-accent" />
              </div>
            </Link>
          ))}
        </div>
      )}

      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="New catalogue project"
        description="Give the initiative a name your team will recognise. You can archive it later without losing data."
        footer={
          <>
            <Button variant="ghost" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button variant="dark" disabled={name.trim().length < 2} loading={create.isPending} onClick={() => create.mutate()}>
              Create project
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <Field label="Project name" required htmlFor="project-name">
            <Input id="project-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Main catalogue 2026" autoFocus />
          </Field>
          <Field label="Description" htmlFor="project-description" hint="Optional. Who is this catalogue for and what is in scope?">
            <Textarea
              id="project-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Consolidated electrical component catalogue for European distributors."
            />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
