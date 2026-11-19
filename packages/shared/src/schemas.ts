import { z } from 'zod';
import { EXPORT_FORMATS, PRODUCT_STATUSES, ROLES, SEVERITIES } from './types.js';

const boundedEmail = z.string().trim().max(254, 'Email is too long').email();
const boundedPassword = z.string().max(256, 'Password is too long');

export const registerSchema = z.object({
  email: boundedEmail,
  password: boundedPassword.min(8, 'Password must be at least 8 characters'),
  fullName: z.string().min(2).max(120),
  organizationName: z.string().min(2).max(160),
  industry: z.string().max(120).optional(),
  country: z.string().max(80).optional(),
});

export const loginSchema = z.object({
  email: boundedEmail,
  password: boundedPassword.min(1),
});

export const updateOrganizationSchema = z.object({
  name: z.string().min(2).max(160).optional(),
  industry: z.string().max(120).nullable().optional(),
  productCategory: z.string().max(120).nullable().optional(),
  country: z.string().max(80).nullable().optional(),
  unitSystem: z.enum(['metric', 'imperial']).optional(),
  logoUrl: z.string().max(2000).nullable().optional(),
});

export const createProjectSchema = z.object({
  name: z.string().min(1).max(160),
  description: z.string().max(2000).nullable().optional(),
});

export const updateProjectSchema = z.object({
  name: z.string().min(1).max(160).optional(),
  description: z.string().max(2000).nullable().optional(),
  status: z.enum(['active', 'archived']).optional(),
});

export const inviteMemberSchema = z.object({
  email: boundedEmail,
  role: z.enum(ROLES).refine((r) => r !== 'owner', 'An organization can only have one owner'),
});

export const updateMemberSchema = z.object({
  role: z.enum(ROLES).refine((r) => r !== 'owner', 'Ownership transfer is not supported yet'),
});

/**
 * Public invitation acceptance.
 *
 * `email` is optional for the historical token-only flow (a new or password-less
 * account). It is required, and must match the invitation and database account, when
 * the invitation belongs to an account that already has a password: in that case the
 * supplied password is verified against the existing hash and is never overwritten.
 * The token is bounded so unauthenticated callers cannot force unbounded hashing work.
 */
export const acceptInviteSchema = z.object({
  token: z.string().min(1, 'Invitation token is required').max(512, 'Invitation token is too long'),
  email: boundedEmail.optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(256, 'Password is too long'),
});

/** Acceptance for an already authenticated, password-holding account. */
export const acceptInviteAuthenticatedSchema = z.object({
  token: z.string().min(1, 'Invitation token is required').max(512, 'Invitation token is too long'),
});

export const productQuerySchema = z.object({
  search: z.string().max(200).optional(),
  status: z.enum(PRODUCT_STATUSES).optional(),
  category: z.string().max(120).optional(),
  issue: z.enum(['any', 'critical', 'open', 'missing']).optional(),
  classification: z.enum(['any', 'missing', 'suggested', 'approved']).optional(),
  sort: z.enum(['sku', 'name', 'category', 'status', 'completeness', 'updatedAt', 'openIssues']).default('updatedAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

export const attributeInputSchema = z.object({
  key: z.string().min(1).max(80),
  value: z.string().max(2000),
  unit: z.string().max(20).nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  status: z.enum(['extracted', 'suggested', 'approved', 'rejected']).optional(),
});

export const updateProductSchema = z.object({
  sku: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(500).optional(),
  description: z.string().max(5000).nullable().optional(),
  brand: z.string().max(200).nullable().optional(),
  category: z.string().max(200).nullable().optional(),
  status: z.enum(PRODUCT_STATUSES).optional(),
  attributes: z.array(attributeInputSchema).optional(),
});

export const bulkProductSchema = z.object({
  productIds: z.array(z.string().uuid()).min(1).max(1000),
  action: z.enum(['approve', 'reject', 'set_category', 'set_brand', 'delete']),
  value: z.string().max(200).optional(),
});

export const resolveIssueSchema = z.object({
  status: z.enum(['approved', 'rejected', 'open', 'resolved']),
  applyCorrection: z.boolean().optional(),
});

export const classifySchema = z.object({
  classCode: z.string().max(40).optional(),
  classCodeOverride: z.string().max(40).optional(),
  acceptSuggested: z.boolean().optional(),
});

export const saveClassificationSchema = z.object({
  status: z.enum(['suggested', 'approved', 'rejected']).optional(),
  classCode: z.string().max(40).optional(),
  className: z.string().max(200).optional(),
  attributes: z
    .array(
      z.object({
        etimFeature: z.string(),
        etimLabel: z.string(),
        value: z.string().nullable(),
        sourceAttributeKey: z.string().nullable(),
        confidence: z.number().min(0).max(1),
        missing: z.boolean(),
      }),
    )
    .optional(),
});

export const createExportSchema = z.object({
  projectId: z.string().uuid(),
  format: z.enum(EXPORT_FORMATS),
  templateId: z.string().uuid().nullable().optional(),
  productIds: z.array(z.string().uuid()).max(5000).optional(),
  filters: z
    .object({
      status: z.enum(PRODUCT_STATUSES).optional(),
      category: z.string().max(120).optional(),
      search: z.string().max(200).optional(),
    })
    .optional(),
  mapping: z.array(z.object({ column: z.string(), source: z.string(), attributeKey: z.string().optional() })).optional(),
});

export const createTemplateSchema = z.object({
  name: z.string().min(1).max(160),
  format: z.enum(EXPORT_FORMATS),
  mapping: z.array(z.object({ column: z.string(), source: z.string(), attributeKey: z.string().optional() })).min(1),
  filters: z.record(z.string()).optional(),
  isDefault: z.boolean().optional(),
});

export const updateOnboardingTaskSchema = z.object({
  status: z.enum(['pending', 'in_progress', 'blocked', 'complete']).optional(),
  assigneeId: z.string().uuid().nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  customerApproved: z.boolean().optional(),
  title: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
});

export const createOnboardingTaskSchema = z.object({
  organizationId: z.string().uuid(),
  projectId: z.string().uuid().nullable().optional(),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).nullable().optional(),
  assigneeId: z.string().uuid().nullable().optional(),
});

export const validationRuleSchema = z.object({
  code: z.string().min(1).max(60),
  category: z.string().max(120).nullable().optional(),
  field: z.string().max(80).nullable().optional(),
  severity: z.enum(SEVERITIES),
  ruleType: z.enum(['required', 'numeric_range', 'unit', 'duplicate', 'enum', 'regex', 'length']),
  config: z.record(z.unknown()).optional(),
  message: z.string().max(500),
  active: z.boolean().optional(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type ProductQuery = z.infer<typeof productQuerySchema>;
