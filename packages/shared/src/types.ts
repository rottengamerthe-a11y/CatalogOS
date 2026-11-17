export const ROLES = ['owner', 'admin', 'editor', 'reviewer'] as const;
export type Role = (typeof ROLES)[number];

export const SEVERITIES = ['critical', 'warning', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

export const PRODUCT_STATUSES = ['extracted', 'needs_review', 'approved', 'rejected'] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];

export const JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const FILE_STATUSES = ['uploaded', 'queued', 'processing', 'processed', 'failed'] as const;
export type FileStatus = (typeof FILE_STATUSES)[number];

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

export interface UploadedFile {
  id: string;
  organizationId: string;
  projectId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  status: FileStatus;
  errorMessage: string | null;
  storageKey: string;
  uploadedBy: string | null;
  createdAt: string;
}

export interface IngestionJob {
  id: string;
  organizationId: string;
  projectId: string;
  fileId: string;
  status: JobStatus;
  stage: string;
  progress: number;
  error: string | null;
  stats: IngestionStats;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

export interface IngestionStats {
  rowsSeen?: number;
  productsCreated?: number;
  productsUpdated?: number;
  attributesExtracted?: number;
  issuesRaised?: number;
  sheets?: string[];
  durationMs?: number;
  warnings?: string[];
  provider?: string;
}

export interface SourceLocator {
  sheet?: string;
  row?: number;
  column?: string;
  page?: number;
  cell?: string;
}

export interface ProductSource {
  id: string;
  productId: string;
  fileId: string;
  fileName?: string;
  locator: SourceLocator;
  rawValue: string | null;
  field: string | null;
  confidence: number;
  createdAt: string;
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
  confidence: number;
  status: AttributeStatus;
  sourceId: string | null;
  updatedAt: string;
}

export interface Product {
  id: string;
  organizationId: string;
  projectId: string;
  sku: string;
  name: string;
  description: string | null;
  brand: string | null;
  category: string | null;
  status: ProductStatus;
  completeness: number;
  confidence: number;
  attributeCount: number;
  openIssues: number;
  criticalIssues: number;
  classificationCode?: string | null;
  classificationStatus?: MappingStatus | null;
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
