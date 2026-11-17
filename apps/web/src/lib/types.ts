import type {
  AuditLogEntry,
  CatalogueProject,
  ClassificationMapping,
  DashboardMetrics,
  ExportJob,
  ExportError,
  ExportTemplate,
  IngestionJob,
  OnboardingTask,
  Organization,
  Product,
  ProductAttribute,
  ProductSource,
  Role,
  Session,
  Severity,
  UploadedFile,
  UsageSummary,
  User,
  ValidationIssue,
} from '@catalogos/shared';

export type {
  AuditLogEntry,
  CatalogueProject,
  ClassificationMapping,
  DashboardMetrics,
  ExportJob,
  ExportError,
  ExportTemplate,
  IngestionJob,
  OnboardingTask,
  Organization,
  Product,
  ProductAttribute,
  ProductSource,
  Role,
  Session,
  Severity,
  UploadedFile,
  UsageSummary,
  User,
  ValidationIssue,
};

export interface ProductListResponse {
  items: Product[];
  total: number;
  page: number;
  pageSize: number;
  categories: string[];
}

export interface ProductDetailResponse extends Product {
  attributes: (ProductAttribute & {
    sourceFileName?: string | null;
    sourceLocator?: Record<string, unknown> | null;
  })[];
  sources: ProductSource[];
  issues: (ValidationIssue & { resolvedByName?: string | null })[];
  classification: ClassificationMapping | null;
  history: AuditLogEntry[];
  missingRequired: string[];
  allowedAttributes: { key: string; label: string; group: string; unit: string | null; dataType: string }[];
}

export interface JobWithFile extends IngestionJob {
  fileName?: string;
}

export interface QueueIssue extends ValidationIssue {
  sku: string;
  productName: string;
}

export interface ValidationSummaryResponse {
  issues: { severity: Severity; rule_code: string; n: number }[];
  recentJobs: IngestionJob[];
}

export interface IssuesResponse {
  items: QueueIssue[];
  total: number;
  page: number;
  pageSize: number;
  ruleCodes: { rule_code: string; n: number }[];
}

export interface ClassificationSummary {
  meta: { scheme: string; version: string; licensed: boolean; notice: string };
  total: number;
  suggested: number;
  approved: number;
  missing: number;
  gaps: { etim_feature: string; n: number }[];
}

export interface EtimClassItem {
  code: string;
  name: string;
  group: string;
  features: { code: string; label: string; unit: string | null; required: boolean; sourceKeys: string[] }[];
}

export interface DashboardResponse extends DashboardMetrics {
  classificationSuggested: number;
  averageConfidence: number;
}

export interface InternalCustomer {
  id: string;
  name: string;
  slug: string;
  plan: string;
  industry: string | null;
  country: string | null;
  createdAt: string;
  productCount: number;
  projectCount: number;
  fileCount: number;
  openIssues: number;
  openTasks: number;
  members: number;
  specialists: string | null;
}

export interface ValidationRuleRecord {
  id: string;
  code: string;
  category: string | null;
  field: string | null;
  severity: Severity;
  ruleType: string;
  config: Record<string, unknown>;
  message: string;
  active: boolean;
  isGlobal: boolean;
}

export interface MemberRecord {
  id: string;
  organizationId: string;
  userId: string;
  role: Role;
  email: string;
  fullName: string;
  createdAt: string;
}
