export const ROLES = ['owner', 'admin', 'editor', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];

export const SEVERITIES = ['critical', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const PRODUCT_STATUSES = ['extracted', 'needs_review', 'approved', 'rejected'] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

/**
 * Evidence lifecycle for an extracted field.
 *
 * - verified: the value was read from a real source locator (and, for AI output, an
 *   exact quotation was matched against the source text).
 * - unverified: the value exists but its evidence could not be established.
 * - conflict: competing claims exist and nobody has resolved them.
 * - approved / rejected: a human reviewed the claim.
 */
export const EVIDENCE_STATUSES = ['verified', 'unverified', 'conflict', 'approved', 'rejected'] as const;
export type EvidenceStatus = (typeof EVIDENCE_STATUSES)[number];

export const EXTRACTION_METHODS = ['deterministic', 'ai', 'manual'] as const;
export type ExtractionMethod = (typeof EXTRACTION_METHODS)[number];

/** Filter values accepted by the review queue. `missing` is derived, not a stored state. */
export const EVIDENCE_FILTERS = ['all', 'verified', 'unverified', 'conflict', 'approved', 'rejected', 'missing'] as const;
export type EvidenceFilter = (typeof EVIDENCE_FILTERS)[number];

/** Export jobs keep their existing lifecycle. Ingestion jobs use the Phase 3A states below. */
export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const INGESTION_JOB_STATUSES = ['queued', 'processing', 'completed', 'failed'] as const;
export type IngestionJobStatus = (typeof INGESTION_JOB_STATUSES)[number];

export const FILE_STATUSES = ['uploaded', 'queued', 'processing', 'processed', 'failed'] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];

export const DOCUMENT_FORMATS = ['pdf', 'xlsx', 'xls', 'csv'] as const;
export type DocumentFormat = (typeof DOCUMENT_FORMATS)[number];

export const ISSUE_STATUSES = ['open', 'approved', 'rejected', 'resolved'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const MAPPING_STATUSES = ['suggested', 'approved', 'rejected'] as const;
export type MappingStatus = (typeof MAPPING_STATUSES)[number];

export const EXPORT_FORMATS = ['xlsx', 'csv', 'json'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const ATTRIBUTE_GROUPS = [
  'identification',
  'electrical',
  'mechanical',
  'materials',
  'compliance',
  'packaging',
  'commercial',
  'other',
] as const;
export type AttributeGroup = (typeof ATTRIBUTE_GROUPS)[number];

export const PROJECT_STATUSES = ['active', 'archived'] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** Attribute lifecycle: extracted values start as `suggested` when confidence is low. */
export const ATTRIBUTE_STATUSES = ['extracted', 'suggested', 'approved', 'rejected'] as const;
export type AttributeStatus = (typeof ATTRIBUTE_STATUSES)[number];

export interface User {
  id: string;
  email: string;
  fullName: string;
  isInternal?: boolean;
  createdAt: string;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  industry: string | null;
  productCategory: string | null;
  country: string | null;
  unitSystem: 'metric' | 'imperial';
  logoUrl: string | null;
  plan: string;
  productLimit: number;
  createdAt: string;
}

export interface Membership {
  id: string;
  organizationId: string;
  userId: string;
  role: Role;
  email?: string;
  fullName?: string;
  createdAt: string;
}

export interface Session {
  token: string;
  user: User;
  organization: Organization;
  role: Role;
}

export interface CatalogueProject {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  status: ProjectStatus;
  fileCount: number;
  productCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentMetadata {
  /** Content-detected format. Client-provided MIME types are never trusted. */
  format: DocumentFormat;
  mimeType: string;
  pages?: number;
  sheets?: string[];
  rows?: number;
  columns?: number;
  delimiter?: string;
  hasText?: boolean;
  warnings?: string[];
}

export interface UploadedFile {
  id: string;
  organizationId: string;
  projectId: string;
  fileName: string;
  format: DocumentFormat | null;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  status: FileStatus;
  errorMessage: string | null;
  metadata: DocumentMetadata | Record<string, never>;
  uploadedBy: string | null;
  createdAt: string;
}

export interface IngestionJob {
  id: string;
  organizationId: string;
  projectId: string;
  fileId: string;
  status: IngestionJobStatus;
  stage: string;
  progress: number;
  error: string | null;
  stats: IngestionStats;
  attempts: number;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface IngestionUsage {
  provider?: string;
  model?: string;
  requests: number;
  retries: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  latencyMs: number;
}

export interface IngestionStats {
  /** Legacy extraction counters remain optional for historical jobs. */
  rowsSeen?: number;
  productsCreated?: number;
  productsUpdated?: number;
  productsUnchanged?: number;
  productsSkipped?: number;
  attributesExtracted?: number;
  sourcesRecorded?: number;
  conflicts?: number;
  unverifiedFields?: number;
  duplicateCandidates?: number;
  issuesRaised?: number;
  sheets?: string[];
  durationMs?: number;
  warnings?: string[];
  recognized?: boolean;
  reviewRequired?: boolean;
  outcomeKind?: 'completed' | 'partial_with_warnings' | 'zero_products' | 'failed';
  entityAssembly?: { unresolvedCount?: number; rejectedCount?: number; [key: string]: unknown };
  provider?: string;
  aiUsed?: boolean;
  usage?: IngestionUsage;
  /** Phase 3A document metadata. */
  format?: DocumentFormat;
  pages?: number;
  sheetNames?: string[];
  rowCount?: number;
  columnCount?: number;
  delimiter?: string;
  hasText?: boolean;
}

export interface SourceLocator {
  sheet?: string;
  row?: number;
  column?: string;
  page?: number;
  cell?: string;
  /** ZIP entry name, when a document was extracted from an archive. */
  entry?: string;
}

export interface ProductSource {
  id: string;
  productId: string;
  fileId: string;
  fileName?: string;
  locator: SourceLocator;
  /** Exactly what the source document contained. */
  rawValue: string | null;
  /** CatalogOS's normalised value for the same claim. */
  normalizedValue: string | null;
  unit: string | null;
  field: string | null;
  fieldLabel: string | null;
  /** Surrounding source text or row context used to interpret the value. */
  sourceContext: string | null;
  extractionMethod: ExtractionMethod;
  provider: string | null;
  evidenceStatus: EvidenceStatus;
  jobId: string | null;
  confidence: number;
  conditionSignature?: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProductAttribute {
  id: string;
  productId: string;
  key: string;
  label: string;
  group: AttributeGroup;
  value: string;
  unit: string | null;
  dataType: 'string' | 'number' | 'boolean' | 'enum';
  conditions?: Record<string, string | null | undefined> | null;
  conditionSignature?: string;
  confidence: number;
  status: AttributeStatus;
  sourceId: string | null;
  rawValue: string | null;
  sourceContext: string | null;
  extractionMethod: ExtractionMethod;
  provider: string | null;
  evidenceStatus: EvidenceStatus;
  /**
   * Evidence values come from a claim and keep `sourceId`. Manual values were typed
   * by a person; the canonical value changed, but the original claim and raw source
   * text are still linked from `sourceId`/`rawValue`/`sourceContext`.
   */
  valueSource: 'evidence' | 'manual';
  manualValue: string | null;
  manualEditedBy: string | null;
  manualEditedAt: string | null;
  updatedAt: string;
}

export interface EvidenceSummary {
  /** Number of claims in each review state, excluding rejected duplicate rows. */
  verified: number;
  unverified: number;
  conflict: number;
  approved: number;
  rejected: number;
  /** Required fields with no value in this record. */
  missing: number;
  total: number;
  potentialDuplicate: boolean;
  extractionMethods: ExtractionMethod[];
}

export const NAME_RESOLUTION_STATUSES = [
  'source_name',
  'family_fallback',
  'placeholder_sku',
  'manual',
] as const;

export type NameResolutionStatus = (typeof NAME_RESOLUTION_STATUSES)[number];

export interface Product {
  id: string;
  organizationId: string;
  projectId: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  /** Source-grounded product family / series context, separate from taxonomy category. */
  productFamily?: string | null;
  /** Indicates how `name` was resolved (`source_name`, `family_fallback`, or `placeholder_sku`). */
  nameResolutionStatus?: NameResolutionStatus;
  /** Structured category, when the product has been assigned one. */
  categoryId?: string | null;
  /** Full `Parent / Child` path for display. */
  categoryPath?: string | null;
  status: ProductStatus;
  completeness: number;
  confidence: number;
  attributeCount: number;
  openIssues: number;
  criticalIssues: number;
  classificationCode?: string | null;
  classificationStatus?: MappingStatus | null;
  evidence: EvidenceSummary;
  createdAt: string;
  updatedAt: string;
  approvedAt: string | null;
}

export interface ValidationIssue {
  id: string;
  organizationId: string;
  productId: string;
  ruleCode: string;
  severity: Severity;
  field: string | null;
  message: string;
  suggestion: string | null;
  status: IssueStatus;
  resolvedBy: string | null;
  resolvedAt: string | null;
  sourceId: string | null;
  fileId?: string | null;
  createdAt: string;
}

export interface ClassificationMapping {
  id: string;
  organizationId: string;
  productId: string;
  scheme: string;
  classCode: string;
  className: string;
  confidence: number;
  status: MappingStatus;
  attributes: ClassificationAttributeMapping[];
  createdAt: string;
  updatedAt: string;
}

export interface ClassificationAttributeMapping {
  etimFeature: string;
  etimLabel: string;
  value: string | null;
  sourceAttributeKey: string | null;
  confidence: number;
  missing: boolean;
}

export interface ExportTemplate {
  id: string;
  organizationId: string;
  name: string;
  format: ExportFormat;
  mapping: ExportFieldMapping[];
  filters: Record<string, string>;
  isDefault: boolean;
  createdAt: string;
}

export interface ExportFieldMapping {
  column: string;
  source: string;
  attributeKey?: string;
  conditionSignature?: string;
}

export interface ExportJob {
  id: string;
  organizationId: string;
  projectId: string;
  templateId: string | null;
  format: ExportFormat;
  status: JobStatus;
  productCount: number;
  errorMessage: string | null;
  errors: ExportError[];
  createdBy: string | null;
  createdAt: string;
  finishedAt: string | null;
  fileName: string | null;
  errorReportFileName: string | null;
}

export interface ExportError {
  entityId: string;
  sku: string;
  field: string | null;
  message: string;
  severity: Severity;
}

export interface AuditLogEntry {
  id: string;
  organizationId: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  entityType: string;
  entityId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface OnboardingTask {
  id: string;
  organizationId: string;
  organizationName?: string;
  projectId: string | null;
  projectName?: string | null;
  title: string;
  description: string | null;
  status: 'pending' | 'in_progress' | 'blocked' | 'complete';
  assigneeId: string | null;
  assigneeEmail: string | null;
  notes: string | null;
  customerApproved: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardMetrics {
  totalProducts: number;
  processedProducts: number;
  awaitingReview: number;
  criticalIssues: number;
  missingAttributes: number;
  classificationComplete: number;
  approvedProducts: number;
  completeness: number;
  validationPassRate: number;
  recentUploads: RecentActivity[];
  recentExports: RecentActivity[];
  statusBreakdown: Record<ProductStatus, number>;
}

export interface RecentActivity {
  id: string;
  label: string;
  status: string;
  meta: string;
  createdAt: string;
}

export interface Paginated<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ProductDetail extends Product {
  attributes: ProductAttribute[];
  sources: ProductSource[];
  issues: ValidationIssue[];
  classification: ClassificationMapping | null;
  history: AuditLogEntry[];
  duplicateCandidates: { id: string; sku: string; name: string; brand: string | null }[];
}

export interface EtimClass {
  code: string;
  name: string;
  group: string;
  keywords: string[];
  features: { code: string; label: string; unit: string | null; required: boolean }[];
}

export interface SubscriptionInfo {
  plan: string;
  status: string;
  seats: number;
  productLimit: number;
  productsUsed: number;
  currentPeriodEnd: string | null;
}

export interface UsageSummary {
  subscription: SubscriptionInfo;
  members: number;
  projects: number;
}

/* -------------------------------------------------------------------------- */
/* Phase 3C — product information management                                   */
/* -------------------------------------------------------------------------- */

export const CATEGORY_SCHEMES = ['custom', 'etim', 'other'] as const;
export type CategoryScheme = (typeof CATEGORY_SCHEMES)[number];

export const CATEGORY_ATTRIBUTE_TYPES = ['string', 'number', 'boolean', 'enum'] as const;
export type CategoryAttributeType = (typeof CATEGORY_ATTRIBUTE_TYPES)[number];

export interface CategoryAttributeRecord {
  id: string;
  organizationId: string;
  categoryId: string;
  key: string;
  label: string;
  dataType: CategoryAttributeType;
  unit: string | null;
  required: boolean;
  enumValues: string[];
  helpText: string | null;
  sortOrder: number;
  /** True when the definition is inherited from an ancestor category. */
  inherited?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProductCategory {
  id: string;
  organizationId: string;
  parentId: string | null;
  name: string;
  description: string | null;
  scheme: CategoryScheme;
  externalCode: string | null;
  templateId: string | null;
  sortOrder: number;
  path: string;
  productCount: number;
  requiredAttributeCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CategoryTreeNode extends ProductCategory {
  children: CategoryTreeNode[];
}

export interface AttributeTemplate {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  attributes: Omit<CategoryAttributeRecord, 'id' | 'organizationId' | 'categoryId' | 'createdAt' | 'updatedAt' | 'inherited'>[];
  createdAt: string;
  updatedAt: string;
}

export interface MergeCandidate {
  id: string;
  sku: string;
  name: string;
  brand: string | null;
  category: string | null;
  status: ProductStatus;
  completeness: number;
  attributeCount: number;
  sourceCount: number;
  conflictCount: number;
  matchingIdentifiers: string[];
  attributes: ProductAttribute[];
  sources: ProductSource[];
}

export interface ProductMergeResult {
  canonicalProductId: string;
  merged: number;
  movedClaims: number;
  movedAttributes: number;
  conflicts: number;
  mergeEventIds: string[];
}

export interface DataQualityCategoryRow {
  categoryId: string | null;
  name: string;
  products: number;
  averageCompleteness: number;
  missingRequired: number;
}

export interface DataQualitySummary {
  totalProducts: number;
  averageCompleteness: number;
  completeProducts: number;
  buckets: { complete: number; good: number; partial: number; weak: number };
  missingRequiredProducts: number;
  missingIdentifierProducts: number;
  duplicateIdentifierProducts: number;
  conflictingSpecProducts: number;
  unverifiedAttributeProducts: number;
  awaitingEvidenceReviewProducts: number;
  shortDescriptionProducts: number;
  categorizedProducts: number;
  uncategorizedProducts: number;
  issuesByRule: { ruleCode: string; severity: Severity; count: number }[];
  categories: DataQualityCategoryRow[];
}
