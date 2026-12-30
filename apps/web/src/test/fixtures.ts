import type { Organization, Session } from '@catalogos/shared';

export function makeOrganization(overrides: Partial<Organization> = {}): Organization {
  return {
    id: 'org_1',
    name: 'Northwind Components',
    slug: 'northwind-components',
    industry: 'Electrical components',
    productCategory: 'Switchgear',
    country: 'Germany',
    unitSystem: 'metric',
    logoUrl: null,
    plan: 'team',
    productLimit: 5000,
    createdAt: '2026-01-05T09:00:00.000Z',
    ...overrides,
  };
}

export function makeSession(overrides: Partial<Session> = {}): Session {
  const organization = overrides.organization ?? makeOrganization();
  return {
    token: 'session-token',
    user: {
      id: 'user_1',
      email: 'invitee@example.com',
      fullName: 'Invited Person',
      createdAt: '2026-01-05T09:00:00.000Z',
    },
    organization,
    role: 'editor',
    ...overrides,
  };
}
