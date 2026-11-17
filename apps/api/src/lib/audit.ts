import type { FastifyRequest } from 'fastify';
import { getDb } from '../db/index.js';

export async function recordAudit(
  req: FastifyRequest | null,
  input: {
    organizationId: string;
    actorId: string | null;
    action: string;
    entityType: string;
    entityId?: string | null;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  const db = await getDb();
  await db.query(
    `insert into audit_logs (organization_id, actor_id, action, entity_type, entity_id, metadata, ip)
     values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [
      input.organizationId,
      input.actorId,
      input.action,
      input.entityType,
      input.entityId ?? null,
      JSON.stringify(input.metadata ?? {}),
      req?.ip ?? null,
    ],
  );
}
