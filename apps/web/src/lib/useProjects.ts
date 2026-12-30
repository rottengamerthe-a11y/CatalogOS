import { useQuery } from '@tanstack/react-query';
import type { CatalogueProject } from '@catalogos/shared';
import { api } from './api';

export function useProjects() {
  return useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
  });
}

/** The project selected in the sidebar, falling back to the first active project. */
export function useActiveProject() {
  return useQuery({
    queryKey: ['projects'],
    queryFn: () => api<CatalogueProject[]>('/api/projects'),
    select: (projects) => {
      const stored = localStorage.getItem('catalogos.projectId');
      return (
        projects.find((project) => project.id === stored) ??
        projects.find((project) => project.status === 'active') ??
        projects[0] ??
        null
      );
    },
  });
}
