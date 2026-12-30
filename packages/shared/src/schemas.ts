import { z } from 'zod';
import {
  CATEGORY_ATTRIBUTE_TYPES,
  CATEGORY_SCHEMES,
  EXPORT_FORMATS,
  NAME_RESOLUTION_STATUSES,
  PRODUCT_STATUSES,
  ROLES,
  SEVERITIES,
} from './types.js';

const boundedEmail = z.string().trim().max(254, 'Email is too long').email();
const boundedPassword = z.string().max(256, 'Password is too long');

/**
 * Hard upper bounds for user-supplied collections.
 *
 * Zod validates the array length before parsing elements, so a bounded array rejects
 * an oversized payload with one issue instead of allocating one issue per element.
 * This is defense-in-depth for GHSA-mrhx-c7xc-m3w5 alongside the patched Zod version.
 */
const MAX_COLLECTION_ITEMS = 1000;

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
  categoryId: z.string().uuid().optional(),
  productFamily: z.string().max(200).optional(),
  nameResolutionStatus: z.enum(NAME_RESOLUTION_STATUSES).optional(),
  issue: z.enum(['any', 'critical', 'open', 'missing']).optional(),
  classification: z.enum(['any', 'missing', 'suggested', 'approved']).optional(),
  evidence: z.enum(['all', 'verified', 'unverified', 'conflict', 'approved', 'rejected', 'missing']).optional(),
  duplicate: z.enum(['any', 'potential']).optional(),
  sort: z.enum(['sku', 'name', 'category', 'status', 'completeness', 'updatedAt', 'openIssues']).default('updatedAt'),
  direction: z.enum(['asc', 'desc']).default('desc'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(25),
});

/**
 * A human decision on one evidence claim. Approving may copy the claim into the
 * canonical product record; that is a separate write capability checked by the route.
 */
export const reviewClaimSchema = z.object({
  status: z.enum(['approved', 'rejected', 'unverified']),
  applyToProduct: z.boolean().optional(),
  value: z.string().max(5000).optional(),
  unit: z.string().max(20).nullable().optional(),
});

export const attributeInputSchema = z.object({
  id: z.string().uuid().optional(),
  key: z.string().min(1).max(80),
  value: z.string().max(2000),
  unit: z.string().max(20).nullable().optional(),
  conditions: z.record(z.string(), z.string().nullable().optional()).nullable().optional(),
  conditionSignature: z.string().max(500).optional(),
  confidence: z.number().min(0).max(1).optional(),
  status: z.enum(['extracted', 'suggested', 'approved', 'rejected']).optional(),
});

export const updateProductSchema = z.object({
  sku: z.string().min(1).max(120).optional(),
  name: z.string().min(1).max(500).optional(),
  description: z.string().max(5000).nullable().optional(),
  brand: z.string().max(200).nullable().optional(),
  category: z.string().max(200).nullable().optional(),
  /** Source-grounded product family / series context, separate from taxonomy category. */
  productFamily: z.string().max(200).nullable().optional(),
  /** Server-managed resolution status; clients cannot set or override it via PATCH. */
  nameResolutionStatus: z.never().optional(),
  /** Structured category assignment. The server validates tenant ownership. */
  categoryId: z.string().uuid().nullable().optional(),
  status: z.enum(PRODUCT_STATUSES).optional(),
  attributes: z.array(attributeInputSchema).max(MAX_COLLECTION_ITEMS, 'Too many attributes').optional(),
});

export const bulkProductSchema = z.object({
  productIds: z.array(z.string().uuid()).min(1).max(1000),
  action: z.enum(['approve', 'reject', 'set_category', 'set_brand', 'delete']),
  value: z.string().max(200).optional(),
  /** Structured category for `set_category`, when the caller uses the category tree. */
  categoryId: z.string().uuid().nullable().optional(),
});

/**
 * A merge is destructive and must be explicit. `confirm` is a literal true so a
 * client cannot trigger it by accident while reusing a preview payload.
 */
export const mergeProductsSchema = z.object({
  canonicalProductId: z.string().uuid(),
  duplicateProductIds: z.array(z.string().uuid()).min(1).max(50),
  confirm: z.literal(true),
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
        etimFeature: z.string().max(80),
        etimLabel: z.string().max(200),
        value: z.string().max(2000).nullable(),
        sourceAttributeKey: z.string().max(80).nullable(),
        confidence: z.number().min(0).max(1),
        missing: z.boolean(),
      }),
    )
    .max(MAX_COLLECTION_ITEMS, 'Too many classification attributes')
    .optional(),
});

/* -------------------------------------------------------------------------- */
/* Phase 3C — categories, attribute templates and merges                       */
/* -------------------------------------------------------------------------- */

const attributeKeySchema = z
  .string()
  .min(2)
  .max(80)
  .regex(/^[a-z][a-z0-9_]+$/, 'Attribute keys use lower-case letters, digits and underscores');

export const categoryAttributeInputSchema = z.object({
  key: attributeKeySchema,
  label: z.string().min(1).max(160),
  dataType: z.enum(CATEGORY_ATTRIBUTE_TYPES).default('string'),
  unit: z.string().max(20).nullable().optional(),
  required: z.boolean().optional(),
  enumValues: z.array(z.string().max(120)).max(200).optional(),
  helpText: z.string().max(2000).nullable().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

export const createCategorySchema = z.object({
  name: z.string().trim().min(1).max(160),
  parentId: z.string().uuid().nullable().optional(),
  description: z.string().max(2000).nullable().optional(),
  scheme: z.enum(CATEGORY_SCHEMES).default('custom'),
  externalCode: z.string().max(80).nullable().optional(),
  templateId: z.string().uuid().nullable().optional(),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

export const updateCategorySchema = createCategorySchema.partial();

export const attributeTemplateSchema = z.object({
  name: z.string().trim().min(1).max(160),
  description: z.string().max(2000).nullable().optional(),
  attributes: z.array(categoryAttributeInputSchema).max(200, 'Too many template attributes'),
});

export const applyAttributeTemplateSchema = z.object({
  templateId: z.string().uuid(),
  /** Optional safety: overwrite existing category definitions with the template. */
  overwrite: z.boolean().optional(),
});

export const exportMappingSchema = z
  .array(
    z.object({
      column: z.string().min(1).max(200),
      source: z.enum(['field', 'attribute', 'attributes', 'classification', 'constant']),
      attributeKey: z.string().max(80).optional(),
      conditionSignature: z.string().max(400).optional(),
    }),
  )
  .min(1)
  .max(MAX_COLLECTION_ITEMS, 'Too many mapping entries');

export const createExportSchema = z.object({
  projectId: z.string().uuid(),
  format: z.enum(EXPORT_FORMATS),
  templateId: z.string().uuid().nullable().optional(),
  productIds: z.array(z.string().uuid()).max(5000).optional(),
  filters: z
    .object({
      status: z.enum(PRODUCT_STATUSES).optional(),
      category: z.string().max(120).optional(),
      categoryId: z.string().uuid().optional(),
      search: z.string().max(200).optional(),
    })
    .optional(),
  mapping: exportMappingSchema.optional(),
});

export const createTemplateSchema = z.object({
  name: z.string().min(1).max(160),
  format: z.enum(EXPORT_FORMATS),
  mapping: exportMappingSchema,
  filters: z.record(z.string(), z.string()).optional(),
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
  config: z.record(z.string(), z.unknown()).optional(),
  message: z.string().max(500),
  active: z.boolean().optional(),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type ProductQuery = z.infer<typeof productQuerySchema>;
