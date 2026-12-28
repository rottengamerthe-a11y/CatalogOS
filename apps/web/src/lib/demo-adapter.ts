import type {
  AttributeTemplate,
  AuditLogEntry,
  CatalogueProject,
  CategoryAttributeRecord,
  CategoryTreeNode,
  ClassificationMapping,
  DataQualitySummary,
  EvidenceSummary,
  ExportJob,
  ExportTemplate,
  OnboardingTask,
  Organization,
  Product,
  ProductAttribute,
  ProductSource,
  ProductStatus,
  Role,
  UploadedFile,
  UsageSummary,
} from '@catalogos/shared';
import type {
  ClassificationSummary,
  DashboardResponse,
  EtimClassItem,
  IssuesResponse,
  JobWithFile,
  ProductDetailResponse,
  ProductListResponse,
  QueueIssue,
  ValidationSummaryResponse,
} from './types';

const ORG_ID = '00000000-0000-4000-8000-000000000010';
const USER_ID = '00000000-0000-4000-8000-000000000001';
const PROJ_SWITCHGEAR_ID = '11111111-1111-4111-8111-111111111101';
const PROJ_BUSBAR_ID = '11111111-1111-4111-8111-111111111102';
const CAT_MCCB_ID = '22222222-2222-4222-8222-222222222201';
const CAT_ACCESSORIES_ID = '22222222-2222-4222-8222-222222222202';
const CAT_METERING_ID = '22222222-2222-4222-8222-222222222203';

function makeEvidence(approved: number, verified: number, unverified: number, conflict: number, missing = 0): EvidenceSummary {
  return {
    verified,
    unverified,
    conflict,
    approved,
    rejected: 0,
    missing,
    total: approved + verified + unverified + conflict,
    potentialDuplicate: false,
    extractionMethods: ['deterministic'],
  };
}

function makeProduct(
  idx: number,
  projectId: string,
  sku: string,
  name: string,
  brand: string,
  productFamily: string,
  categoryId: string,
  category: string,
  categoryPath: string,
  status: ProductStatus,
  price: number,
  stockStatus: Product['stockStatus'],
  classificationCode: string,
  completeness: number,
  openIssues: number,
  criticalIssues: number,
  evidence: EvidenceSummary,
  description: string,
): Product {
  const ts = new Date(Date.UTC(2026, 11, 20, 9, idx * 3)).toISOString();
  return {
    id: `33333333-3333-4333-8333-${String(idx).padStart(12, '0')}`,
    organizationId: ORG_ID,
    projectId,
    sku,
    name,
    description,
    brand,
    category,
    productFamily,
    nameResolutionStatus: status === 'approved' ? 'source_name' : 'family_fallback',
    categoryId,
    categoryPath,
    status,
    completeness,
    confidence: status === 'approved' ? 0.98 : 0.91,
    attributeCount: 3,
    openIssues,
    criticalIssues,
    classificationCode,
    classificationStatus: status === 'approved' ? 'approved' : 'suggested',
    evidence,
    stockStatus,
    price,
    currency: 'EUR',
    variants: [
      { id: `var-${idx}-a`, sku: `${sku}-3P`, name: '3-Pole Standard', stockStatus: 'in_stock', price },
      { id: `var-${idx}-b`, sku: `${sku}-4P`, name: '4-Pole Neutral', stockStatus: 'made_to_order', price: Math.round(price * 1.18) },
    ],
    createdAt: ts,
    updatedAt: ts,
    approvedAt: status === 'approved' ? ts : null,
  };
}

interface DemoState {
  organization: Organization;
  projects: CatalogueProject[];
  categories: CategoryTreeNode[];
  categoryAttributes: Record<string, CategoryAttributeRecord[]>;
  attributeTemplates: AttributeTemplate[];
  products: Product[];
  attributesByProduct: Record<string, ProductAttribute[]>;
  sourcesByProduct: Record<string, ProductSource[]>;
  issues: QueueIssue[];
  files: UploadedFile[];
  jobs: JobWithFile[];
  exportTemplates: ExportTemplate[];
  exports: ExportJob[];
  members: Array<{ id: string; userId: string; email: string; fullName: string; role: Role; createdAt: string }>;
  invitations: Array<{ id: string; email: string; role: Role; expiresAt: string; createdAt: string }>;
  validationRules: Array<{ id: string; ruleCode: string; label: string; severity: 'critical' | 'warning' | 'info'; active: boolean }>;
  audit: AuditLogEntry[];
  onboarding: OnboardingTask[];
}

function createInitialState(): DemoState {
  const products: Product[] = [
    makeProduct(1, PROJ_SWITCHGEAR_ID, '4 202 05', 'DPX³ 250 Thermal-Magnetic MCCB 160A 3P 25kA', 'Legrand', 'DPX³ 250', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'approved', 284, 'in_stock', 'EC000228', 100, 0, 0, makeEvidence(5, 0, 0, 0), 'Thermal-magnetic moulded case circuit breaker for commercial main distribution boards.'),
    makeProduct(2, PROJ_SWITCHGEAR_ID, '4 202 07', 'DPX³ 250 Thermal-Magnetic MCCB 200A 3P 25kA', 'Legrand', 'DPX³ 250', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'approved', 318, 'in_stock', 'EC000228', 100, 0, 0, makeEvidence(5, 0, 0, 0), '200A 3-pole thermal-magnetic circuit breaker with adjustable thermal overload.'),
    makeProduct(3, PROJ_SWITCHGEAR_ID, '4 202 09', 'DPX³ 250 Thermal-Magnetic MCCB 250A 3P 36kA', 'Legrand', 'DPX³ 250', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'approved', 362, 'in_stock', 'EC000228', 100, 0, 0, makeEvidence(5, 0, 0, 0), '250A 3-pole high-breaking-capacity MCCB with front-access terminals.'),
    makeProduct(4, PROJ_SWITCHGEAR_ID, '4 202 35', 'DPX³ 250 Thermal-Magnetic MCCB 160A 4P 36kA', 'Legrand', 'DPX³ 250', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'needs_review', 345, 'low_stock', 'EC000228', 88, 1, 0, makeEvidence(3, 1, 1, 0), '4-pole thermal-magnetic breaker with protected neutral pole.'),
    makeProduct(5, PROJ_SWITCHGEAR_ID, '4 203 00', 'DPX³-I 250 Trip-Free Isolator Switch 250A 3P', 'Legrand', 'DPX³-I 250', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'approved', 215, 'in_stock', 'EC000216', 100, 0, 0, makeEvidence(5, 0, 0, 0), 'Load-break isolator switch for emergency mains isolation.'),
    makeProduct(6, PROJ_SWITCHGEAR_ID, 'EZC250H3200', 'EasyPact EZC250H Circuit Breaker 200A 3P 36kA', 'Schneider Electric', 'EasyPact EZC', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'approved', 295, 'in_stock', 'EC000228', 100, 0, 0, makeEvidence(5, 0, 0, 0), 'Fixed thermal-magnetic circuit breaker for OEM panel builders.'),
    makeProduct(7, PROJ_SWITCHGEAR_ID, 'EZC250H3250', 'EasyPact EZC250H Circuit Breaker 250A 3P 36kA', 'Schneider Electric', 'EasyPact EZC', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'needs_review', 332, 'in_stock', 'EC000228', 84, 1, 1, makeEvidence(2, 2, 0, 1), '250A EasyPact EZC250H frame with conflicting Icu claim across summary and rating table.'),
    makeProduct(8, PROJ_SWITCHGEAR_ID, 'EZC400H4320N', 'EasyPact EZC400H 4P 3t Circuit Breaker 320A', 'Schneider Electric', 'EasyPact EZC', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'extracted', 540, 'made_to_order', 'EC000228', 78, 1, 0, makeEvidence(1, 3, 1, 0), '400A frame 4-pole asymmetric trip circuit breaker.'),
    makeProduct(9, PROJ_SWITCHGEAR_ID, '140G-G2E3-D16', 'Bulletin 140G G-Frame MCCB 160A 3P 35kA', 'Rockwell Automation', 'Bulletin 140G', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'approved', 410, 'in_stock', 'EC000228', 100, 0, 0, makeEvidence(5, 0, 0, 0), 'UL 489 & IEC 60947-2 global moulded case circuit breaker.'),
    makeProduct(10, PROJ_SWITCHGEAR_ID, '140G-J2H4-D25*', 'Bulletin 140G J-Frame MCCB 250A 4P 50kA', 'Rockwell Automation', 'Bulletin 140G', CAT_MCCB_ID, 'Moulded Case Circuit Breakers', 'Power Distribution / Moulded Case Circuit Breakers', 'needs_review', 495, 'low_stock', 'EC000228', 85, 1, 0, makeEvidence(3, 1, 1, 0), 'High-interrupting J-frame breaker with footnote terminal kit requirement.'),
    makeProduct(11, PROJ_BUSBAR_ID, '4 210 04', 'Direct Rotary Handle Kit for DPX³ 160/250', 'Legrand', 'DPX³ Accessories', CAT_ACCESSORIES_ID, 'Switchgear Accessories', 'Power Distribution / Switchgear Accessories', 'approved', 74, 'in_stock', 'EC000229', 100, 0, 0, makeEvidence(4, 0, 0, 0), 'IP55 door-interlocked direct rotary handle.'),
    makeProduct(12, PROJ_BUSBAR_ID, '4 210 45', '230V AC Shunt Release Coil for DPX³ 250', 'Legrand', 'DPX³ Accessories', CAT_ACCESSORIES_ID, 'Switchgear Accessories', 'Power Distribution / Switchgear Accessories', 'approved', 92, 'in_stock', 'EC001023', 100, 0, 0, makeEvidence(4, 0, 0, 0), 'Remote trip shunt coil rated 200-277V AC/DC.'),
    makeProduct(13, PROJ_BUSBAR_ID, 'EMD-3P-MID', 'DIN-Rail 3-Phase Multifunction Power Meter MID', 'Yorven Systems', 'EnerMetrix DIN', CAT_METERING_ID, 'Metering & Monitoring', 'Power Distribution / Metering & Monitoring', 'approved', 189, 'in_stock', 'EC001506', 100, 0, 0, makeEvidence(5, 0, 0, 0), 'Class 0.5S Modbus RTU / RS485 energy sub-meter.'),
    makeProduct(14, PROJ_BUSBAR_ID, 'SPD-T12-40K', 'Type 1+2 Surge Protection Device 40kA 4P', 'Yorven Systems', 'GuardSurge Pro', CAT_METERING_ID, 'Metering & Monitoring', 'Power Distribution / Metering & Monitoring', 'needs_review', 148, 'out_of_stock', 'EC000941', 80, 1, 0, makeEvidence(2, 2, 1, 0), 'Pluggable MOV+GDT arrester with remote signalling contact.'),
  ];

  const attributesByProduct: Record<string, ProductAttribute[]> = {};
  const sourcesByProduct: Record<string, ProductSource[]> = {};

  for (const p of products) {
    const srcId = `44444444-4444-4444-8444-${p.id.slice(-12)}`;
    const fileId = p.projectId === PROJ_SWITCHGEAR_ID ? '55555555-5555-4555-8555-000000000001' : '55555555-5555-4555-8555-000000000002';
    const fileName = p.projectId === PROJ_SWITCHGEAR_ID ? 'DPX3_250TM_Technical_Catalog.pdf' : 'Architectural_Accessories_2026.pdf';
    sourcesByProduct[p.id] = [
      {
        id: srcId,
        productId: p.id,
        fileId,
        fileName,
        locator: { page: 28, row: Number(p.id.slice(-2)), column: 'In (A)' },
        rawValue: p.sku.includes('160') ? '160 A' : p.sku.includes('200') ? '200 A' : '250 A',
        normalizedValue: p.sku.includes('160') ? '160' : p.sku.includes('200') ? '200' : '250',
        unit: 'A',
        field: 'rated_current',
        fieldLabel: 'Rated current (In)',
        sourceContext: `${p.productFamily ?? ''} | ${p.sku} | ${p.name}`,
        extractionMethod: 'deterministic',
        provider: 'pdf-entity-v2.15.1',
        evidenceStatus: p.status === 'approved' ? 'approved' : 'verified',
        jobId: '66666666-6666-4666-8666-000000000001',
        confidence: 0.97,
        reviewedBy: p.status === 'approved' ? USER_ID : null,
        reviewedAt: p.status === 'approved' ? p.updatedAt : null,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
      },
    ];
    attributesByProduct[p.id] = [
      {
        id: `attr-${p.id.slice(-4)}-1`,
        productId: p.id,
        key: 'rated_current',
        label: 'Rated current (In)',
        group: 'electrical',
        value: p.sku.includes('160') ? '160' : p.sku.includes('200') ? '200' : '250',
        unit: 'A',
        dataType: 'number',
        confidence: 0.98,
        status: p.status === 'approved' ? 'approved' : 'extracted',
        sourceId: srcId,
        rawValue: p.sku.includes('160') ? '160 A' : p.sku.includes('200') ? '200 A' : '250 A',
        sourceContext: `${p.productFamily ?? ''} | ${p.sku}`,
        extractionMethod: 'deterministic',
        provider: 'pdf-entity-v2.15.1',
        evidenceStatus: p.status === 'approved' ? 'approved' : 'verified',
        valueSource: 'evidence',
        manualValue: null,
        manualEditedBy: null,
        manualEditedAt: null,
        updatedAt: p.updatedAt,
      },
      {
        id: `attr-${p.id.slice(-4)}-2`,
        productId: p.id,
        key: 'breaking_capacity',
        label: 'Breaking capacity (Icu)',
        group: 'electrical',
        value: p.name.includes('50kA') ? '50' : p.name.includes('36kA') || p.name.includes('35kA') ? '36' : '25',
        unit: 'kA',
        dataType: 'number',
        conditions: { voltage: '400 V AC' },
        conditionSignature: 'voltage=400 V AC',
        confidence: 0.95,
        status: p.status === 'approved' ? 'approved' : 'extracted',
        sourceId: srcId,
        rawValue: '36 kA @ 400/415 V AC',
        sourceContext: 'Breaking capacity Icu per IEC 60947-2',
        extractionMethod: 'deterministic',
        provider: 'pdf-entity-v2.15.1',
        evidenceStatus: p.sku === 'EZC250H3250' ? 'conflict' : p.status === 'approved' ? 'approved' : 'verified',
        valueSource: 'evidence',
        manualValue: null,
        manualEditedBy: null,
        manualEditedAt: null,
        updatedAt: p.updatedAt,
      },
      {
        id: `attr-${p.id.slice(-4)}-3`,
        productId: p.id,
        key: 'poles',
        label: 'Number of poles',
        group: 'mechanical',
        value: p.name.includes('4P') ? '4P' : '3P',
        unit: null,
        dataType: 'enum',
        confidence: 0.99,
        status: p.status === 'approved' ? 'approved' : 'extracted',
        sourceId: srcId,
        rawValue: p.name.includes('4P') ? '4P' : '3P',
        sourceContext: 'Pole configuration column',
        extractionMethod: 'deterministic',
        provider: 'pdf-entity-v2.15.1',
        evidenceStatus: 'approved',
        valueSource: 'evidence',
        manualValue: null,
        manualEditedBy: null,
        manualEditedAt: null,
        updatedAt: p.updatedAt,
      },
    ];
  }

  const p7 = products[6]!;
  const p4 = products[3]!;
  const p10 = products[9]!;

  const issues: QueueIssue[] = [
    {
      id: '77777777-7777-4777-8777-000000000001',
      organizationId: ORG_ID,
      productId: p7.id,
      sku: p7.sku,
      productName: p7.name,
      ruleCode: 'CONFLICT_SPEC',
      severity: 'critical',
      field: 'breaking_capacity',
      message: 'Conflicting Icu values extracted: 36 kA (P73-T1) vs 50 kA (P82 summary banner).',
      suggestion: '36',
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      sourceId: sourcesByProduct[p7.id]?.[0]?.id ?? null,
      fileId: '55555555-5555-4555-8555-000000000001',
      createdAt: p7.createdAt,
    },
    {
      id: '77777777-7777-4777-8777-000000000002',
      organizationId: ORG_ID,
      productId: p4.id,
      sku: p4.sku,
      productName: p4.name,
      ruleCode: 'UNVERIFIED_EVIDENCE',
      severity: 'warning',
      field: 'rated_voltage',
      message: 'Rated operational voltage (Ue = 690 V AC) needs reviewer sign-off.',
      suggestion: '690',
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      sourceId: sourcesByProduct[p4.id]?.[0]?.id ?? null,
      fileId: '55555555-5555-4555-8555-000000000001',
      createdAt: p4.createdAt,
    },
    {
      id: '77777777-7777-4777-8777-000000000003',
      organizationId: ORG_ID,
      productId: p10.id,
      sku: p10.sku,
      productName: p10.name,
      ruleCode: 'FOOTNOTE_MARKER',
      severity: 'warning',
      field: 'sku',
      message: 'Catalog number contains footnote asterisk (*) indicating mandatory lug kit.',
      suggestion: null,
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      sourceId: sourcesByProduct[p10.id]?.[0]?.id ?? null,
      fileId: '55555555-5555-4555-8555-000000000001',
      createdAt: p10.createdAt,
    },
  ];

  const file1: UploadedFile = {
    id: '55555555-5555-4555-8555-000000000001',
    organizationId: ORG_ID,
    projectId: PROJ_SWITCHGEAR_ID,
    fileName: 'DPX3_250TM_Technical_Catalog.pdf',
    format: 'pdf',
    mimeType: 'application/pdf',
    sizeBytes: 4_820_410,
    checksum: 'aea95f2c74c42e5fcacdfaca935d5454dcda69ce94200d612c5a268596441334',
    status: 'processed',
    errorMessage: null,
    metadata: { format: 'pdf', mimeType: 'application/pdf', pages: 14, hasText: true },
    uploadedBy: USER_ID,
    createdAt: '2026-12-20T09:00:00.000Z',
  };
  const file2: UploadedFile = {
    id: '55555555-5555-4555-8555-000000000002',
    organizationId: ORG_ID,
    projectId: PROJ_BUSBAR_ID,
    fileName: 'Architectural_Accessories_2026.pdf',
    format: 'pdf',
    mimeType: 'application/pdf',
    sizeBytes: 2_140_900,
    checksum: '529d264b3f6d6f2107ee2ea606d63d2d5b073a7a53ad13d91e9c0162cf24de34',
    status: 'processed',
    errorMessage: null,
    metadata: { format: 'pdf', mimeType: 'application/pdf', pages: 8, hasText: true },
    uploadedBy: USER_ID,
    createdAt: '2026-12-21T11:15:00.000Z',
  };

  const jobs: JobWithFile[] = [
    {
      id: '66666666-6666-4666-8666-000000000001',
      organizationId: ORG_ID,
      projectId: PROJ_SWITCHGEAR_ID,
      fileId: file1.id,
      fileName: file1.fileName,
      status: 'completed',
      stage: 'complete',
      progress: 100,
      error: null,
      stats: {
        pages: 14,
        productsCreated: 10,
        attributesExtracted: 48,
        sourcesRecorded: 64,
        outcomeKind: 'completed',
        provider: 'deterministic',
        durationMs: 4210,
      },
      attempts: 0,
      startedAt: '2026-12-20T09:00:02.000Z',
      finishedAt: '2026-12-20T09:00:06.000Z',
      createdAt: '2026-12-20T09:00:01.000Z',
    },
    {
      id: '66666666-6666-4666-8666-000000000002',
      organizationId: ORG_ID,
      projectId: PROJ_BUSBAR_ID,
      fileId: file2.id,
      fileName: file2.fileName,
      status: 'completed',
      stage: 'complete',
      progress: 100,
      error: null,
      stats: {
        pages: 8,
        productsCreated: 4,
        attributesExtracted: 18,
        sourcesRecorded: 22,
        outcomeKind: 'completed',
        provider: 'deterministic',
        durationMs: 2150,
      },
      attempts: 0,
      startedAt: '2026-12-21T11:15:02.000Z',
      finishedAt: '2026-12-21T11:15:04.000Z',
      createdAt: '2026-12-21T11:15:01.000Z',
    },
  ];

  const categories: CategoryTreeNode[] = [
    {
      id: '22222222-2222-4222-8222-222222222200',
      organizationId: ORG_ID,
      parentId: null,
      name: 'Power Distribution',
      description: 'Low-voltage industrial and architectural distribution equipment',
      scheme: 'etim',
      externalCode: 'EG000017',
      templateId: null,
      sortOrder: 1,
      path: 'Power Distribution',
      productCount: 14,
      requiredAttributeCount: 3,
      children: [
        {
          id: CAT_MCCB_ID,
          organizationId: ORG_ID,
          parentId: '22222222-2222-4222-8222-222222222200',
          name: 'Moulded Case Circuit Breakers',
          description: 'Thermal-magnetic and electronic MCCBs (16A - 630A)',
          scheme: 'etim',
          externalCode: 'EC000228',
          templateId: 'tpl-1',
          sortOrder: 1,
          path: 'Power Distribution / Moulded Case Circuit Breakers',
          productCount: 10,
          requiredAttributeCount: 3,
          children: [],
          createdAt: '2026-01-15T09:00:00.000Z',
          updatedAt: '2026-01-15T09:00:00.000Z',
        },
        {
          id: CAT_ACCESSORIES_ID,
          organizationId: ORG_ID,
          parentId: '22222222-2222-4222-8222-222222222200',
          name: 'Switchgear Accessories',
          description: 'Rotary handles, shunt releases, and terminal shields',
          scheme: 'etim',
          externalCode: 'EC000229',
          templateId: null,
          sortOrder: 2,
          path: 'Power Distribution / Switchgear Accessories',
          productCount: 2,
          requiredAttributeCount: 0,
          children: [],
          createdAt: '2026-01-15T09:00:00.000Z',
          updatedAt: '2026-01-15T09:00:00.000Z',
        },
        {
          id: CAT_METERING_ID,
          organizationId: ORG_ID,
          parentId: '22222222-2222-4222-8222-222222222200',
          name: 'Metering & Monitoring',
          description: 'DIN-rail energy meters and surge protection',
          scheme: 'etim',
          externalCode: 'EC001506',
          templateId: null,
          sortOrder: 3,
          path: 'Power Distribution / Metering & Monitoring',
          productCount: 2,
          requiredAttributeCount: 0,
          children: [],
          createdAt: '2026-01-15T09:00:00.000Z',
          updatedAt: '2026-01-15T09:00:00.000Z',
        },
      ],
      createdAt: '2026-01-15T09:00:00.000Z',
      updatedAt: '2026-01-15T09:00:00.000Z',
    },
  ];

  const exportTemplate1: ExportTemplate = {
    id: '88888888-8888-4888-8888-000000000001',
    organizationId: ORG_ID,
    name: 'Standard ETIM + ERP Catalogue (XLSX)',
    format: 'xlsx',
    mapping: [
      { column: 'SKU', source: 'product.sku' },
      { column: 'Product Name', source: 'product.name' },
      { column: 'Product Family', source: 'product.productFamily' },
      { column: 'Brand', source: 'product.brand' },
      { column: 'ETIM Class', source: 'product.classificationCode' },
      { column: 'Rated Current (A)', source: 'attribute', attributeKey: 'rated_current' },
    ],
    filters: { status: 'approved' },
    isDefault: true,
    createdAt: '2026-12-10T10:00:00.000Z',
  };

  const export1: ExportJob = {
    id: '99999999-9999-4999-8999-000000000001',
    organizationId: ORG_ID,
    projectId: PROJ_SWITCHGEAR_ID,
    templateId: exportTemplate1.id,
    format: 'xlsx',
    status: 'succeeded',
    productCount: 6,
    errorMessage: null,
    errors: [],
    createdBy: USER_ID,
    createdAt: '2026-12-22T15:30:00.000Z',
    finishedAt: '2026-12-22T15:30:02.000Z',
    fileName: 'yorven-dpx3-approved-export.xlsx',
    errorReportFileName: null,
  };

  const p0 = products[0]!;

  return {
    organization: {
      id: ORG_ID,
      name: 'Yorven Demo Catalog',
      slug: 'yorven-demo-catalog',
      industry: 'Industrial Electrical & Switchgear',
      productCategory: 'Circuit Protection & Distribution',
      country: 'Global',
      unitSystem: 'metric',
      logoUrl: null,
      plan: 'Enterprise Showcase',
      productLimit: 5000,
      createdAt: '2026-01-15T09:00:00.000Z',
    },
    projects: [
      {
        id: PROJ_SWITCHGEAR_ID,
        organizationId: ORG_ID,
        name: 'DPX³ 250 Thermal-Magnetic Switchgear',
        description: 'Multi-manufacturer low-voltage MCCB catalogue (Legrand, Schneider, Rockwell)',
        status: 'active',
        fileCount: 1,
        productCount: 10,
        createdAt: '2026-12-20T08:50:00.000Z',
        updatedAt: '2026-12-22T15:30:00.000Z',
      },
      {
        id: PROJ_BUSBAR_ID,
        organizationId: ORG_ID,
        name: 'Architectural Accessories & Metering',
        description: 'Rotary handles, shunt coils, DIN-rail meters, and surge protection',
        status: 'active',
        fileCount: 1,
        productCount: 4,
        createdAt: '2026-12-21T11:10:00.000Z',
        updatedAt: '2026-12-21T11:20:00.000Z',
      },
    ],
    categories,
    categoryAttributes: {
      [CAT_MCCB_ID]: [
        { id: 'ca-1', organizationId: ORG_ID, categoryId: CAT_MCCB_ID, key: 'rated_current', label: 'Rated current (In)', unit: 'A', dataType: 'number', required: true, enumValues: [], helpText: 'Continuous rated current', sortOrder: 1, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z' },
        { id: 'ca-2', organizationId: ORG_ID, categoryId: CAT_MCCB_ID, key: 'breaking_capacity', label: 'Breaking capacity (Icu)', unit: 'kA', dataType: 'number', required: true, enumValues: [], helpText: 'Ultimate short-circuit breaking capacity', sortOrder: 2, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z' },
        { id: 'ca-3', organizationId: ORG_ID, categoryId: CAT_MCCB_ID, key: 'poles', label: 'Number of poles', unit: null, dataType: 'enum', required: true, enumValues: ['3P', '4P'], helpText: null, sortOrder: 3, createdAt: '2026-12-01T10:00:00.000Z', updatedAt: '2026-12-01T10:00:00.000Z' },
      ],
    },
    attributeTemplates: [
      {
        id: 'tpl-1',
        organizationId: ORG_ID,
        name: 'IEC 60947-2 Circuit Breaker Spec Pack',
        description: 'Core electrical and mechanical parameters for MCCB catalogues',
        attributes: [
          { key: 'rated_current', label: 'Rated current (In)', unit: 'A', dataType: 'number', required: true, enumValues: [], helpText: null, sortOrder: 1 },
          { key: 'breaking_capacity', label: 'Breaking capacity (Icu)', unit: 'kA', dataType: 'number', required: true, enumValues: [], helpText: null, sortOrder: 2 },
          { key: 'poles', label: 'Number of poles', unit: null, dataType: 'enum', required: true, enumValues: ['3P', '4P'], helpText: null, sortOrder: 3 },
        ],
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
    ],
    products,
    attributesByProduct,
    sourcesByProduct,
    issues,
    files: [file1, file2],
    jobs,
    exportTemplates: [exportTemplate1],
    exports: [export1],
    members: [
      { id: 'mem-1', userId: USER_ID, email: 'alex.mercer@yorven.in', fullName: 'Alex Mercer', role: 'admin', createdAt: '2026-01-15T09:00:00.000Z' },
      { id: 'mem-2', userId: '00000000-0000-4000-8000-000000000002', email: 'priya.nair@yorven.in', fullName: 'Priya Nair', role: 'reviewer', createdAt: '2026-02-01T10:30:00.000Z' },
    ],
    invitations: [],
    validationRules: [
      { id: 'vr-1', ruleCode: 'CONFLICT_SPEC', label: 'Conflicting source specification claims', severity: 'critical', active: true },
      { id: 'vr-2', ruleCode: 'UNVERIFIED_EVIDENCE', label: 'Unverified source quotation or table locator', severity: 'warning', active: true },
      { id: 'vr-3', ruleCode: 'FOOTNOTE_MARKER', label: 'Catalog SKU contains terminal/kit footnote marker', severity: 'info', active: true },
    ],
    audit: [
      {
        id: 'aud-1',
        organizationId: ORG_ID,
        actorId: USER_ID,
        actorEmail: 'alex.mercer@yorven.in',
        action: 'product.approved',
        entityType: 'product',
        entityId: p0.id,
        metadata: { sku: p0.sku },
        createdAt: '2026-12-22T14:10:00.000Z',
      },
      {
        id: 'aud-2',
        organizationId: ORG_ID,
        actorId: USER_ID,
        actorEmail: 'alex.mercer@yorven.in',
        action: 'export.succeeded',
        entityType: 'export_job',
        entityId: export1.id,
        metadata: { format: 'xlsx', productCount: 6 },
        createdAt: '2026-12-22T15:30:02.000Z',
      },
    ],
    onboarding: [
      {
        id: 'onb-1',
        organizationId: ORG_ID,
        organizationName: 'Yorven Demo Catalog',
        projectId: PROJ_SWITCHGEAR_ID,
        projectName: 'DPX³ 250 Thermal-Magnetic Switchgear',
        title: 'Verify IEC 60947-2 ETIM 9.0 mapping for EasyPact EZC',
        description: 'Confirm Icu voltage conditions and approve conflicting summary claims.',
        status: 'in_progress',
        assigneeId: USER_ID,
        assigneeEmail: 'alex.mercer@yorven.in',
        notes: 'Demo onboarding task — click Approve to test workflow.',
        customerApproved: false,
        createdAt: '2026-12-21T09:00:00.000Z',
        updatedAt: '2026-12-22T09:00:00.000Z',
      },
    ],
  };
}

const state: DemoState = createInitialState();

const ETIM_CLASSES: EtimClassItem[] = [
  {
    code: 'EC000228',
    name: 'Power circuit-breaker for trafo/generator/installation protection',
    group: 'EG000017 Switchgear',
    features: [
      { code: 'EF001389', label: 'Rated permanent current Iu', unit: 'A', required: true, sourceKeys: ['rated_current'] },
      { code: 'EF007049', label: 'Rated short-circuit breaking capacity Icu at 400 V, 50 Hz', unit: 'kA', required: true, sourceKeys: ['breaking_capacity'] },
      { code: 'EF001391', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
    ],
  },
  {
    code: 'EC000216',
    name: 'Switch disconnector',
    group: 'EG000017 Switchgear',
    features: [
      { code: 'EF001389', label: 'Rated permanent current Iu', unit: 'A', required: true, sourceKeys: ['rated_current'] },
      { code: 'EF001391', label: 'Number of poles', unit: null, required: true, sourceKeys: ['poles'] },
    ],
  },
  {
    code: 'EC000229',
    name: 'Handle for power circuit',
    group: 'EG000017 Switchgear',
    features: [],
  },
  {
    code: 'EC001506',
    name: 'Electronic kilowatt-hour meter',
    group: 'EG000023 Metering',
    features: [],
  },
];

function computeDashboard(projectId?: string | null): DashboardResponse {
  const scoped = projectId ? state.products.filter((p) => p.projectId === projectId) : state.products;
  const approved = scoped.filter((p) => p.status === 'approved').length;
  const needsReview = scoped.filter((p) => p.status === 'needs_review').length;
  const extracted = scoped.filter((p) => p.status === 'extracted').length;
  const rejected = scoped.filter((p) => p.status === 'rejected').length;
  const criticalIssues = scoped.reduce((sum, p) => sum + p.criticalIssues, 0);
  const avgCompleteness = scoped.length
    ? Math.round(scoped.reduce((sum, p) => sum + p.completeness, 0) / scoped.length)
    : 100;

  return {
    totalProducts: scoped.length,
    processedProducts: scoped.length,
    awaitingReview: needsReview + extracted,
    criticalIssues,
    missingAttributes: scoped.reduce((sum, p) => sum + p.evidence.missing, 0),
    classificationComplete: scoped.filter((p) => p.classificationStatus === 'approved').length,
    classificationSuggested: scoped.filter((p) => p.classificationStatus === 'suggested').length,
    approvedProducts: approved,
    completeness: avgCompleteness,
    averageConfidence: 0.95,
    validationPassRate: scoped.length ? Math.round((approved / scoped.length) * 100) : 100,
    recentUploads: state.files.slice(0, 5).map((f) => ({
      id: f.id,
      label: f.fileName,
      status: f.status,
      meta: `${f.format?.toUpperCase() ?? 'PDF'} · ${Math.round(f.sizeBytes / 1024)} KB`,
      createdAt: f.createdAt,
    })),
    recentExports: state.exports.slice(0, 5).map((e) => ({
      id: e.id,
      label: e.fileName ?? `${e.format.toUpperCase()} export`,
      status: e.status,
      meta: `${e.productCount} products · ${e.format.toUpperCase()}`,
      createdAt: e.createdAt,
    })),
    statusBreakdown: {
      extracted,
      needs_review: needsReview,
      approved,
      rejected,
    },
  };
}

function computeUsage(): UsageSummary {
  return {
    subscription: {
      plan: state.organization.plan,
      status: 'active',
      seats: state.members.length,
      productLimit: state.organization.productLimit,
      productsUsed: state.products.length,
      currentPeriodEnd: '2027-01-01T00:00:00.000Z',
    },
    members: state.members.length,
    projects: state.projects.length,
  };
}

function syncProjectCounts(): void {
  for (const proj of state.projects) {
    proj.productCount = state.products.filter((p) => p.projectId === proj.id).length;
    proj.fileCount = state.files.filter((f) => f.projectId === proj.id).length;
  }
}

export async function demoRequest<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const url = new URL(path, 'https://demo.catalogos.local');
  const p = url.pathname;
  const q = url.searchParams;
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;

  if (p === '/api/projects' && method === 'GET') {
    syncProjectCounts();
    return [...state.projects] as T;
  }
  if (p === '/api/projects' && method === 'POST') {
    const now = new Date().toISOString();
    const created: CatalogueProject = {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      name: String(b.name ?? 'New Demo Project'),
      description: b.description ? String(b.description) : null,
      status: 'active',
      fileCount: 0,
      productCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    state.projects.unshift(created);
    return created as T;
  }
  const projectMatch = p.match(/^\/api\/projects\/([^/]+)$/);
  if (projectMatch) {
    const proj = state.projects.find((x) => x.id === projectMatch[1]) ?? state.projects[0]!;
    if (method === 'PATCH') {
      if (b.name) proj.name = String(b.name);
      if (b.description !== undefined) proj.description = b.description ? String(b.description) : null;
      if (b.status === 'active' || b.status === 'archived') proj.status = b.status;
      proj.updatedAt = new Date().toISOString();
    }
    return { ...proj } as T;
  }

  if (p === '/api/dashboard') {
    return computeDashboard(q.get('projectId')) as T;
  }
  if (p === '/api/usage') {
    return computeUsage() as T;
  }

  if (p === '/api/categories' && method === 'GET') {
    return { items: state.categories } as T;
  }
  if (p === '/api/categories' && method === 'POST') {
    const now = new Date().toISOString();
    const name = String(b.name ?? 'New Category');
    const node: CategoryTreeNode = {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      parentId: b.parentId ? String(b.parentId) : null,
      name,
      description: b.description ? String(b.description) : null,
      scheme: 'custom',
      externalCode: null,
      templateId: null,
      sortOrder: state.categories.length + 1,
      path: name,
      productCount: 0,
      requiredAttributeCount: 0,
      children: [],
      createdAt: now,
      updatedAt: now,
    };
    state.categories.push(node);
    return { id: node.id } as T;
  }
  const catAttrMatch = p.match(/^\/api\/categories\/([^/]+)\/attributes$/);
  if (catAttrMatch) {
    const catId = catAttrMatch[1]!;
    if (method === 'GET') return { items: state.categoryAttributes[catId] ?? [] } as T;
    if (method === 'POST') {
      const now = new Date().toISOString();
      const rec: CategoryAttributeRecord = {
        id: crypto.randomUUID(),
        organizationId: ORG_ID,
        categoryId: catId,
        key: String(b.key ?? 'custom_attr'),
        label: String(b.label ?? 'Custom Attribute'),
        unit: b.unit ? String(b.unit) : null,
        dataType: (b.dataType as CategoryAttributeRecord['dataType']) ?? 'string',
        required: Boolean(b.required),
        enumValues: [],
        helpText: null,
        sortOrder: (state.categoryAttributes[catId]?.length ?? 0) + 1,
        createdAt: now,
        updatedAt: now,
      };
      state.categoryAttributes[catId] = [...(state.categoryAttributes[catId] ?? []), rec];
      return rec as T;
    }
  }
  if (p === '/api/attribute-templates' && method === 'GET') {
    return { items: state.attributeTemplates } as T;
  }

  const projProductsMatch = p.match(/^\/api\/projects\/([^/]+)\/products$/);
  if (projProductsMatch) {
    const projectId = projProductsMatch[1]!;
    if (method === 'POST') {
      const idx = state.products.length + 1;
      const created = makeProduct(
        idx,
        projectId,
        String(b.sku ?? `DEMO-${100 + idx}`),
        String(b.name ?? 'New Switchgear Product'),
        String(b.brand ?? 'Yorven Systems'),
        String(b.productFamily ?? 'Demo Series'),
        CAT_MCCB_ID,
        String(b.category ?? 'Moulded Case Circuit Breakers'),
        'Power Distribution / Moulded Case Circuit Breakers',
        'needs_review',
        Number(b.price ?? 199),
        'in_stock',
        'EC000228',
        90,
        0,
        0,
        makeEvidence(1, 2, 0, 0),
        b.description ? String(b.description) : 'Created interactively in demo workspace.',
      );
      state.products.unshift(created);
      state.attributesByProduct[created.id] = [];
      state.sourcesByProduct[created.id] = [];
      syncProjectCounts();
      return created as T;
    }

    let items = state.products.filter((x) => x.projectId === projectId);
    const search = (q.get('search') ?? '').trim().toLowerCase();
    if (search) {
      items = items.filter(
        (x) =>
          x.sku.toLowerCase().includes(search) ||
          x.name.toLowerCase().includes(search) ||
          (x.brand ?? '').toLowerCase().includes(search) ||
          (x.productFamily ?? '').toLowerCase().includes(search),
      );
    }
    const status = q.get('status');
    if (status && status !== 'all') items = items.filter((x) => x.status === status);
    const category = q.get('category');
    if (category && category !== 'all') items = items.filter((x) => x.category === category);
    const family = q.get('productFamily');
    if (family && family !== 'all') items = items.filter((x) => x.productFamily === family);
    const nameRes = q.get('nameResolutionStatus');
    if (nameRes && nameRes !== 'all') items = items.filter((x) => x.nameResolutionStatus === nameRes);

    const sort = q.get('sort') ?? 'updatedAt';
    const order = q.get('order') === 'asc' ? 1 : -1;
    items = [...items].sort((a, c) => {
      if (sort === 'sku') return a.sku.localeCompare(c.sku) * order;
      if (sort === 'name') return a.name.localeCompare(c.name) * order;
      if (sort === 'completeness') return (a.completeness - c.completeness) * order;
      return a.updatedAt.localeCompare(c.updatedAt) * order;
    });

    const page = Math.max(1, Number(q.get('page') ?? 1));
    const pageSize = Math.max(1, Number(q.get('pageSize') ?? 25));
    const paged = items.slice((page - 1) * pageSize, page * pageSize);
    const allProj = state.products.filter((x) => x.projectId === projectId);
    const resp: ProductListResponse = {
      items: paged,
      total: items.length,
      page,
      pageSize,
      categories: Array.from(new Set(allProj.map((x) => x.category).filter(Boolean) as string[])),
      productFamilies: Array.from(new Set(allProj.map((x) => x.productFamily).filter(Boolean) as string[])),
    };
    return resp as T;
  }

  if (p === '/api/products/bulk' && method === 'POST') {
    const ids = Array.isArray(b.productIds) ? (b.productIds as string[]) : [];
    const status = b.status as ProductStatus | undefined;
    let updated = 0;
    for (const prod of state.products) {
      if (!ids.includes(prod.id)) continue;
      if (status) {
        prod.status = status;
        prod.approvedAt = status === 'approved' ? new Date().toISOString() : null;
      }
      if (b.categoryId !== undefined) prod.categoryId = b.categoryId ? String(b.categoryId) : null;
      prod.updatedAt = new Date().toISOString();
      updated += 1;
    }
    return { updated, skipped: 0 } as T;
  }

  const prodDetailMatch = p.match(/^\/api\/products\/([^/]+)$/);
  if (prodDetailMatch) {
    const prod = state.products.find((x) => x.id === prodDetailMatch[1]) ?? state.products[0]!;
    if (method === 'PATCH') {
      if (b.name !== undefined) {
        prod.name = String(b.name);
        prod.nameResolutionStatus = 'manual';
      }
      if (b.productFamily !== undefined) prod.productFamily = b.productFamily ? String(b.productFamily) : null;
      if (b.brand !== undefined) prod.brand = b.brand ? String(b.brand) : null;
      if (b.description !== undefined) prod.description = b.description ? String(b.description) : null;
      if (b.category !== undefined) prod.category = b.category ? String(b.category) : null;
      if (b.status !== undefined) {
        prod.status = b.status as ProductStatus;
        prod.approvedAt = prod.status === 'approved' ? new Date().toISOString() : null;
      }
      prod.updatedAt = new Date().toISOString();
    } else if (method === 'DELETE') {
      state.products = state.products.filter((x) => x.id !== prod.id);
      syncProjectCounts();
      return { ok: true } as T;
    }

    const attrs = (state.attributesByProduct[prod.id] ?? []).map((a) => ({
      ...a,
      sourceFileName: 'DPX3_250TM_Technical_Catalog.pdf',
      sourceLocator: { page: 28, column: a.label },
    }));
    const detail: ProductDetailResponse = {
      ...prod,
      attributes: attrs,
      sources: state.sourcesByProduct[prod.id] ?? [],
      issues: state.issues.filter((i) => i.productId === prod.id),
      classification: prod.classificationCode
        ? {
            id: `cls-${prod.id.slice(-4)}`,
            organizationId: ORG_ID,
            productId: prod.id,
            scheme: 'ETIM 9.0',
            classCode: prod.classificationCode,
            className: ETIM_CLASSES.find((c) => c.code === prod.classificationCode)?.name ?? 'Power circuit-breaker',
            confidence: 0.94,
            status: prod.classificationStatus ?? 'suggested',
            attributes: [],
            createdAt: prod.createdAt,
            updatedAt: prod.updatedAt,
          }
        : null,
      history: state.audit.filter((a) => a.entityId === prod.id || a.entityType === 'product').slice(0, 10),
      missingRequired: [],
      duplicateCandidates: [],
      allowedAttributes: [
        { key: 'rated_current', label: 'Rated current (In)', group: 'electrical', unit: 'A', dataType: 'number' },
        { key: 'breaking_capacity', label: 'Breaking capacity (Icu)', group: 'electrical', unit: 'kA', dataType: 'number' },
        { key: 'poles', label: 'Number of poles', group: 'mechanical', unit: null, dataType: 'enum' },
      ],
    };
    return detail as T;
  }

  const prodAttrMatch = p.match(/^\/api\/products\/([^/]+)\/attributes$/);
  if (prodAttrMatch && method === 'POST') {
    const prodId = prodAttrMatch[1]!;
    const now = new Date().toISOString();
    const attr: ProductAttribute = {
      id: crypto.randomUUID(),
      productId: prodId,
      key: String(b.key ?? 'custom'),
      label: String(b.label ?? b.key ?? 'Custom Attribute'),
      group: (b.group as ProductAttribute['group']) ?? 'other',
      value: String(b.value ?? ''),
      unit: b.unit ? String(b.unit) : null,
      dataType: 'string',
      confidence: 1,
      status: 'approved',
      sourceId: null,
      rawValue: null,
      sourceContext: null,
      extractionMethod: 'manual',
      provider: null,
      evidenceStatus: 'approved',
      valueSource: 'manual',
      manualValue: String(b.value ?? ''),
      manualEditedBy: USER_ID,
      manualEditedAt: now,
      updatedAt: now,
    };
    state.attributesByProduct[prodId] = [...(state.attributesByProduct[prodId] ?? []), attr];
    return attr as T;
  }

  const prodAttrItemMatch = p.match(/^\/api\/products\/([^/]+)\/attributes\/([^/]+)$/);
  if (prodAttrItemMatch) {
    const prodId = prodAttrItemMatch[1]!;
    const attrId = prodAttrItemMatch[2]!;
    const list = state.attributesByProduct[prodId] ?? [];
    if (method === 'PATCH') {
      const target = list.find((a: ProductAttribute) => a.id === attrId);
      if (target) {
        if (b.value !== undefined) {
          target.value = String(b.value);
          target.manualValue = String(b.value);
          target.valueSource = 'manual';
        }
        if (b.status !== undefined) target.status = b.status as ProductAttribute['status'];
        target.updatedAt = new Date().toISOString();
        return target as T;
      }
    } else if (method === 'DELETE') {
      state.attributesByProduct[prodId] = list.filter((a: ProductAttribute) => a.id !== attrId);
      return { ok: true } as T;
    }
  }

  const sourceReviewMatch = p.match(/^\/api\/sources\/([^/]+)\/review$/);
  if (sourceReviewMatch && method === 'POST') {
    const srcId = sourceReviewMatch[1]!;
    for (const list of Object.values(state.sourcesByProduct)) {
      const src = list.find((s) => s.id === srcId);
      if (src) {
        src.evidenceStatus = (b.status as ProductSource['evidenceStatus']) ?? 'approved';
        src.reviewedBy = USER_ID;
        src.reviewedAt = new Date().toISOString();
        return src as T;
      }
    }
    return { ok: true } as T;
  }

  const projValSumMatch = p.match(/^\/api\/projects\/([^/]+)\/validation-summary$/);
  if (projValSumMatch) {
    const projectId = projValSumMatch[1]!;
    const scoped = state.products.filter((x) => x.projectId === projectId);
    const resp: ValidationSummaryResponse = {
      issues: state.issues
        .filter((i) => i.status === 'open')
        .map((i) => ({ severity: i.severity, rule_code: i.ruleCode, n: 1 })),
      recentJobs: state.jobs.filter((j) => j.projectId === projectId),
      products: {
        total: scoped.length,
        needs_review: scoped.filter((x) => x.status === 'needs_review').length,
        approved: scoped.filter((x) => x.status === 'approved').length,
        potential_duplicates: 0,
      },
      evidence: {
        verified: scoped.reduce((s, x) => s + x.evidence.verified, 0),
        unverified: scoped.reduce((s, x) => s + x.evidence.unverified, 0),
        conflict: scoped.reduce((s, x) => s + x.evidence.conflict, 0),
        approved: scoped.reduce((s, x) => s + x.evidence.approved, 0),
        rejected: 0,
      },
    };
    return resp as T;
  }

  const projDqMatch = p.match(/^\/api\/projects\/([^/]+)\/data-quality$/);
  if (projDqMatch) {
    const openIssues = state.issues.filter((i) => i.status === 'open');
    const resp: DataQualitySummary = {
      totalProducts: state.products.length,
      averageCompleteness: 94,
      completeProducts: state.products.filter((x) => x.completeness === 100).length,
      buckets: {
        complete: state.products.filter((x) => x.completeness === 100).length,
        good: state.products.filter((x) => x.completeness >= 80 && x.completeness < 100).length,
        partial: state.products.filter((x) => x.completeness >= 50 && x.completeness < 80).length,
        weak: state.products.filter((x) => x.completeness < 50).length,
      },
      missingRequiredProducts: 0,
      missingIdentifierProducts: 0,
      duplicateIdentifierProducts: 0,
      conflictingSpecProducts: state.products.filter((x) => x.evidence.conflict > 0).length,
      unverifiedAttributeProducts: state.products.filter((x) => x.evidence.unverified > 0).length,
      awaitingEvidenceReviewProducts: state.products.filter((x) => x.status !== 'approved').length,
      shortDescriptionProducts: 0,
      categorizedProducts: state.products.length,
      uncategorizedProducts: 0,
      issuesByRule: openIssues.map((i) => ({ ruleCode: i.ruleCode, severity: i.severity, count: 1 })),
      categories: [
        { categoryId: CAT_MCCB_ID, name: 'Moulded Case Circuit Breakers', products: 10, averageCompleteness: 94, missingRequired: 0 },
        { categoryId: CAT_ACCESSORIES_ID, name: 'Switchgear Accessories', products: 2, averageCompleteness: 100, missingRequired: 0 },
        { categoryId: CAT_METERING_ID, name: 'Metering & Monitoring', products: 2, averageCompleteness: 90, missingRequired: 0 },
      ],
    };
    return resp as T;
  }

  const projIssuesMatch = p.match(/^\/api\/projects\/([^/]+)\/issues$/);
  if (projIssuesMatch) {
    const statusFilter = q.get('status') ?? 'open';
    const items = statusFilter === 'all' ? state.issues : state.issues.filter((i) => i.status === statusFilter);
    const resp: IssuesResponse = {
      items,
      total: items.length,
      page: 1,
      pageSize: 25,
      ruleCodes: Array.from(new Set(items.map((i) => i.ruleCode))).map((rule_code) => ({
        rule_code,
        n: items.filter((i) => i.ruleCode === rule_code).length,
      })),
    };
    return resp as T;
  }

  const issueActionMatch = p.match(/^\/api\/issues\/([^/]+)$/);
  if (issueActionMatch && method === 'POST') {
    const issue = state.issues.find((i) => i.id === issueActionMatch[1]);
    if (issue) {
      issue.status = b.action === 'reject' ? 'rejected' : 'resolved';
      issue.resolvedBy = USER_ID;
      issue.resolvedAt = new Date().toISOString();
      const prod = state.products.find((x) => x.id === issue.productId);
      if (prod) {
        prod.openIssues = Math.max(0, prod.openIssues - 1);
        if (issue.severity === 'critical') prod.criticalIssues = Math.max(0, prod.criticalIssues - 1);
      }
    }
    return { ok: true, appliedCorrection: Boolean(b.applyCorrection) } as T;
  }

  const projClsSumMatch = p.match(/^\/api\/projects\/([^/]+)\/classification-summary$/);
  if (projClsSumMatch) {
    const scoped = state.products.filter((x) => x.projectId === projClsSumMatch[1]);
    const resp: ClassificationSummary = {
      meta: { scheme: 'ETIM', version: '9.0', licensed: true, notice: 'Demo ETIM 9.0 showcase mapping' },
      total: scoped.length,
      suggested: scoped.filter((x) => x.classificationStatus === 'suggested').length,
      approved: scoped.filter((x) => x.classificationStatus === 'approved').length,
      missing: scoped.filter((x) => !x.classificationCode).length,
      gaps: [],
    };
    return resp as T;
  }
  if (p === '/api/etim/classes') {
    const s = (q.get('search') ?? '').toLowerCase();
    return {
      items: s ? ETIM_CLASSES.filter((c) => c.code.toLowerCase().includes(s) || c.name.toLowerCase().includes(s)) : ETIM_CLASSES,
    } as T;
  }
  const prodClassifyMatch = p.match(/^\/api\/products\/([^/]+)\/classify$/);
  if (prodClassifyMatch && method === 'POST') {
    const prodId = prodClassifyMatch[1]!;
    const prod = state.products.find((x) => x.id === prodId);
    const code = String(b.classCode ?? 'EC000228');
    if (prod) {
      prod.classificationCode = code;
      prod.classificationStatus = 'suggested';
    }
    return {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      productId: prodId,
      scheme: 'ETIM 9.0',
      classCode: code,
      className: ETIM_CLASSES.find((c) => c.code === code)?.name ?? 'Power circuit-breaker',
      confidence: 0.95,
      status: 'suggested',
      attributes: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } satisfies ClassificationMapping as T;
  }
  const prodClassifyApproveMatch = p.match(/^\/api\/products\/([^/]+)\/classification\/approve$/);
  if (prodClassifyApproveMatch && method === 'POST') {
    const prod = state.products.find((x) => x.id === prodClassifyApproveMatch[1]);
    if (prod) prod.classificationStatus = 'approved';
    return { status: 'approved' } as T;
  }

  const projFilesMatch = p.match(/^\/api\/projects\/([^/]+)\/files$/);
  if (projFilesMatch) {
    return state.files.filter((f) => f.projectId === projFilesMatch[1]) as T;
  }
  const projJobsMatch = p.match(/^\/api\/projects\/([^/]+)\/jobs$/);
  if (projJobsMatch) {
    return state.jobs.filter((j) => j.projectId === projJobsMatch[1]) as T;
  }

  if (p === '/api/export-templates' && method === 'GET') return state.exportTemplates as T;
  if (p === '/api/exports' && method === 'GET') return state.exports as T;
  if (p === '/api/exports' && method === 'POST') {
    const now = new Date().toISOString();
    const format = (b.format as ExportJob['format']) ?? 'xlsx';
    const created: ExportJob = {
      id: crypto.randomUUID(),
      organizationId: ORG_ID,
      projectId: String(b.projectId ?? PROJ_SWITCHGEAR_ID),
      templateId: b.templateId ? String(b.templateId) : null,
      format,
      status: 'succeeded',
      productCount: state.products.filter((x) => x.status === 'approved').length,
      errorMessage: null,
      errors: [],
      createdBy: USER_ID,
      createdAt: now,
      finishedAt: now,
      fileName: `yorven-demo-export.${format}`,
      errorReportFileName: null,
    };
    state.exports.unshift(created);
    return { ...created, message: 'Demo export generated.' } as T;
  }
  const exportDownloadMatch = p.match(/^\/api\/exports\/([^/]+)\/download$/);
  if (exportDownloadMatch) {
    const job = state.exports.find((e) => e.id === exportDownloadMatch[1]) ?? state.exports[0];
    const jsonBlob = new Blob([JSON.stringify(state.products.filter((x) => x.status === 'approved'), null, 2)], {
      type: 'application/json',
    });
    return { url: URL.createObjectURL(jsonBlob), fileName: job?.fileName ?? 'yorven-demo-export.json' } as T;
  }

  if (p === '/api/organization') {
    if (method === 'PATCH') {
      if (b.name) state.organization.name = String(b.name);
      if (b.industry !== undefined) state.organization.industry = b.industry ? String(b.industry) : null;
    }
    return state.organization as T;
  }
  if (p === '/api/members') return state.members as T;
  if (p === '/api/invitations') return state.invitations as T;
  if (p === '/api/validation-rules') return state.validationRules as T;
  if (p === '/api/audit') return state.audit as T;
  if (p === '/api/onboarding' && method === 'GET') return state.onboarding as T;
  if (p.match(/^\/api\/onboarding\/[^/]+\/approve$/) && method === 'POST') {
    return { ok: true } as T;
  }

  return {} as T;
}

export function demoUploadFile<T>(path: string, form: FormData): T {
  const projMatch = path.match(/^\/api\/projects\/([^/]+)\/files$/);
  const projectId = projMatch?.[1] ?? PROJ_SWITCHGEAR_ID;
  const file = form.get('file');
  const fileName = file instanceof File ? file.name : 'uploaded-catalogue.pdf';
  const now = new Date().toISOString();
  const uploaded: UploadedFile = {
    id: crypto.randomUUID(),
    organizationId: ORG_ID,
    projectId,
    fileName,
    format: fileName.endsWith('.csv') ? 'csv' : fileName.endsWith('.xlsx') ? 'xlsx' : 'pdf',
    mimeType: file instanceof File && file.type ? file.type : 'application/pdf',
    sizeBytes: file instanceof File ? file.size : 1024,
    checksum: crypto.randomUUID().replace(/-/g, ''),
    status: 'processed',
    errorMessage: null,
    metadata: { format: 'pdf', mimeType: 'application/pdf', pages: 4, hasText: true },
    uploadedBy: USER_ID,
    createdAt: now,
  };
  state.files.unshift(uploaded);
  state.jobs.unshift({
    id: crypto.randomUUID(),
    organizationId: ORG_ID,
    projectId,
    fileId: uploaded.id,
    fileName,
    status: 'completed',
    stage: 'complete',
    progress: 100,
    error: null,
    stats: { pages: 4, productsCreated: 0, outcomeKind: 'completed', provider: 'deterministic', durationMs: 320 },
    attempts: 0,
    startedAt: now,
    finishedAt: now,
    createdAt: now,
  });
  syncProjectCounts();
  return { files: [uploaded], rejected: [] } as T;
}
