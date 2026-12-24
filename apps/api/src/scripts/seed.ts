import ExcelJS from 'exceljs';
import { createHash } from 'node:crypto';
import { getDb, migrate } from '../db/index.js';
import { createWorkspace } from '../services/workspace.js';
import { getStorage, newStorageKey } from '../storage/index.js';
import { runIngestionJob } from '../services/jobRunner.js';
import { refreshProductMetrics, validateProduct } from '../services/ingestion.js';
import { hashPassword } from '../lib/auth.js';
import { recordAudit } from '../lib/audit.js';
import { runExport } from '../services/export.js';
import { loadProductForClassification, suggestForProduct, upsertSuggestion } from '../services/etim/classify.js';

const DEMO_PASSWORD = 'demo1234';

interface SheetSpec {
  name: string;
  headers: string[];
  rows: (string | number)[][];
  fileName: string;
}

async function workbookBuffer(spec: SheetSpec): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(spec.name);
  const title = ws.addRow([`${spec.name} — Nordkraft Elektro GmbH — 2026 catalogue`]);
  title.font = { bold: true, size: 14 };
  ws.mergeCells(1, 1, 1, Math.max(spec.headers.length, 3));
  ws.addRow([]);
  ws.addRow(spec.headers);
  ws.getRow(3).font = { bold: true };
  for (const row of spec.rows) ws.addRow(row);
  ws.columns.forEach((col, i) => {
    col.width = Math.max(14, (spec.headers[i]?.length ?? 10) + 4);
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const MCB_HEADERS = [
  'SKU',
  'Product name',
  'Description',
  'Brand',
  'Category',
  'Rated current',
  'Rated voltage',
  'Poles',
  'Breaking capacity',
  'Frequency',
  'Protection rating',
  'Weight',
  'Material',
  'Certifications',
  'Standards',
  'Packaging quantity',
  'EAN',
];

const mcbs: (string | number)[][] = [
  ['NK-MCB-1P-10', 'Miniature circuit breaker 1P 10 A', 'Single-pole miniature circuit breaker for residential distribution boards, B characteristic.', 'Nordkraft', 'Miniature circuit breaker', '10 A', '230 V', 1, '6 kA', '50 Hz', 'IP20', '0.11 kg', 'Thermoplastic', 'CE, VDE', 'IEC 60898-1', 12, '4012345000017'],
  ['NK-MCB-1P-16', 'Miniature circuit breaker 1P 16 A', 'Single-pole miniature circuit breaker, B characteristic, 6 kA breaking capacity.', 'Nordkraft', 'Miniature circuit breaker', '16 A', '230 V', 1, '6 kA', '50 Hz', 'IP20', '0.11 kg', 'Thermoplastic', 'CE, VDE', 'IEC 60898-1', 12, '4012345000024'],
  ['NK-MCB-1P-20', 'Miniature circuit breaker 1P 20 A', 'Single-pole miniature circuit breaker, B characteristic, for lighting and socket circuits.', 'Nordkraft', 'Miniature circuit breaker', '20 A', '230 V', 1, '6 kA', '50 Hz', 'IP20', '0.11 kg', 'Thermoplastic', 'CE, VDE', 'IEC 60898-1', 12, '4012345000031'],
  ['NK-MCB-2P-32', 'Miniature circuit breaker 2P 32 A', 'Two-pole miniature circuit breaker for three-phase sub-distribution, C characteristic.', 'Nordkraft', 'Miniature circuit breaker', '32 A', '400 V', 2, '10 kA', '50 Hz', 'IP20', '0.24 kg', 'Thermoplastic', 'CE, VDE, RoHS', 'IEC 60898-1', 6, '4012345000048'],
  ['NK-MCB-3P-63', 'MINIATURE CIRCUIT BREAKER 3P 63 A', 'Three-pole miniature circuit breaker for industrial distribution boards.', 'Nordkraft', 'Miniature circuit breaker', '63 A', '400 V', 3, '10 kA', '50 Hz', 'IP20', '0.36 kg', 'Thermoplastic', 'CE, VDE', 'IEC 60898-1', 4, '4012345000055'],
  ['NK-MCB-4P-40', 'Miniature circuit breaker 4P 40 A', '', 'Nordkraft', 'Miniature circuit breaker', '40 A', '400 V', 4, '6 kA', '50 Hz', 'IP20', '0.5 kg', 'Thermoplastic', 'CE', 'IEC 60898-1', 4, '4012345000062'],
  ['NK-MCB-1P-6', 'Miniature circuit breaker 1P 6 A', 'Single-pole miniature circuit breaker for control circuits, B characteristic.', 'Nordkraft', 'Miniature circuit breaker', '6 A', '230 V', 1, '6000 A', '50 Hz', 'IP20', '0.1 kg', 'Thermoplastic', 'CE, VDE', 'IEC 60898-1', 12, '4012345000079'],
];

const RCD_HEADERS = MCB_HEADERS.concat(['Residual current']);

const devices: (string | number)[][] = [
  ['NK-RCD-2P-40-30', 'Residual current device 2P 40 A 30 mA', 'Two-pole residual current device, type A, 30 mA sensitivity for personnel protection.', 'Nordkraft', 'Residual current device', '40 A', '230 V', 2, '6 kA', '50 Hz', 'IP20', '0.26 kg', 'Thermoplastic', 'CE, VDE', 'IEC 61008-1', 6, '4012345000109', '30 mA'],
  ['NK-RCD-4P-63-300', 'Residual current device 4P 63 A 300 mA', 'Four-pole residual current device, type AC, 300 mA for fire protection.', 'Nordkraft', 'Residual current device', '63 A', '400 V', 4, '10 kA', '50 Hz', 'IP20', '0.48 kg', 'Thermoplastic', 'CE, VDE', 'IEC 61008-1', 4, '4012345000116', '300 mA'],
  ['NK-SCHUKO-W', 'Schuko socket outlet white', 'Flush-mounted Schuko socket outlet with shutter, 16 A, 250 V, white.', 'Nordkraft', 'Socket outlet', '16 A', '250 V', 2, '', '50 Hz', 'IP20', '0.08 kg', 'Polycarbonate', 'CE, VDE', 'IEC 60884-1', 10, '4012345000123'],
  ['NK-SCHUKO-B', 'Schuko socket outlet black', 'Flush-mounted Schuko socket outlet with shutter, 16 A, 250 V, anthracite.', 'Nordkraft', 'Socket outlet', '16 A', '250 V', 2, '', '50 Hz', 'IP20', '0.08 kg', 'Polycarbonate', 'CE, VDE', 'IEC 60884-1', 10, '4012345000130'],
  ['NK-SWITCH-1G', 'One-gang wall switch', 'One-gang flush-mounted rocker switch, 10 AX, 250 V, white.', 'Nordkraft', 'Wall switch', '10 A', '250 V', 1, '', '50 Hz', 'IP20', '0.07 kg', 'Polycarbonate', 'CE', 'IEC 60669-1', 10, '4012345000147'],
  ['NK-SWITCH-2G', 'Two-gang wall switch', 'Two-gang flush-mounted rocker switch, 10 AX, 250 V, white.', 'Nordkraft', 'Wall switch', '10 A', '250 V', 2, '', '50 Hz', 'IP20', '0.08 kg', 'Polycarbonate', 'CE', 'IEC 60669-1', 10, '4012345000154'],
  ['NK-TB-2.5-G', 'Terminal block 2.5 mm² grey', 'Screwless feed-through terminal block for 2.5 mm² conductors, grey.', 'Nordkraft', 'Terminal block', '24 A', '800 V', '', '', '', '', '0.006 kg', 'Polyamide', 'CE, RoHS', 'IEC 60947-7-1', 100, '4012345000161'],
  ['NK-TB-4-GY', 'Terminal block 4 mm² grey', 'Screwless feed-through terminal block for 4 mm² conductors, grey.', 'Nordkraft', 'Terminal block', '32 A', '800 V', '', '', '', '', '0.009 kg', 'Polyamide', 'CE, RoHS', 'IEC 60947-7-1', 100, '4012345000178'],
  ['NK-CT-9A-230', 'Contactor 9 A 230 V AC', 'Three-pole AC contactor with 230 V AC coil for motor and lighting loads.', 'Nordkraft', 'Contactor', '9 A', '230 V', 3, '', '50 Hz', 'IP20', '0.32 kg', 'Thermoplastic', 'CE, UL', 'IEC 60947-4-1', 1, '4012345000185'],
  ['NK-CT-25A-230', 'Contactor 25 A 230 V AC', 'Three-pole AC contactor with 230 V AC coil, 11 kW at 400 V.', 'Nordkraft', 'Contactor', '25 A', '230 V', 3, '', '50 Hz', 'IP20', '0.55 kg', 'Thermoplastic', 'CE, UL', 'IEC 60947-4-1', 1, '4012345000192'],
  ['NK-DB-12M', 'Distribution board 12 modules', 'Surface-mounted distribution board for 12 DIN modules, IP40, white door.', 'Nordkraft', 'Distribution board', '', '400 V', 12, '', '50 Hz', 'IP40', '1.4 kg', 'Steel', 'CE', 'IEC 61439-3', 1, '4012345000208'],
  ['NK-DB-24M', 'Distribution board 24 modules', 'Surface-mounted distribution board for 24 DIN modules, IP40, white door.', 'Nordkraft', 'Distribution board', '', '400 V', 24, '', '50 Hz', 'IP40', '2.3 kg', 'Steel', 'CE', 'IEC 61439-3', 1, '4012345000215'],
];

async function seedWorkspaceFiles(organizationId: string, projectId: string, userId: string, files: SheetSpec[]) {
  const db = await getDb();
  const storage = getStorage();
  const jobIds: string[] = [];
  for (const spec of files) {
    const buffer = await workbookBuffer(spec);
    const key = newStorageKey(organizationId, projectId, spec.fileName);
    await storage.put(key, buffer, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    const checksum = createHash('sha256').update(buffer).digest('hex');
    const file = await db.one<{ id: string }>(
      `insert into uploaded_files
         (organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
       values ($1, $2, $3, 'xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', $4, $5, $6, 'queued', $7) returning id`,
      [organizationId, projectId, spec.fileName, buffer.length, checksum, key, userId],
    );
    const job = await db.one<{ id: string }>(
      `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
       values ($1, $2, $3, 'queued', 'queued', 0) returning id`,
      [organizationId, projectId, file!.id],
    );

    jobIds.push(job!.id);
  }
  for (const id of jobIds) await runIngestionJob(id);
  return jobIds;
}

async function csvFile(organizationId: string, projectId: string, userId: string, fileName: string, content: string) {
  const db = await getDb();
  const buffer = Buffer.from(content, 'utf8');
  const key = newStorageKey(organizationId, projectId, fileName);
  await getStorage().put(key, buffer, 'text/csv');
  const checksum = createHash('sha256').update(buffer).digest('hex');
  const file = await db.one<{ id: string }>(
    `insert into uploaded_files
       (organization_id, project_id, file_name, format, mime_type, size_bytes, checksum, storage_key, status, uploaded_by)
     values ($1, $2, $3, 'csv', 'text/csv', $4, $5, $6, 'queued', $7) returning id`,
    [organizationId, projectId, fileName, buffer.length, checksum, key, userId],
  );
  const job = await db.one<{ id: string }>(
    `insert into ingestion_jobs (organization_id, project_id, file_id, status, stage, progress)
     values ($1, $2, $3, 'queued', 'queued', 0) returning id`,
    [organizationId, projectId, file!.id],
  );

  await runIngestionJob(job!.id);
  return job!.id;
}

async function seed() {
  const db = await getDb();
  await migrate(db, (m) => console.log(m));

  const existing = await db.one('select id from users limit 1');
  if (existing) {
    console.log('Seed skipped: the local database already contains data. Run npm run db:reset first.');
    return;
  }

  console.log('Creating workspaces…');
  const main = await createWorkspace({
    email: 'demo@nordkraft.de',
    fullName: 'Lena Fischer',
    passwordHash: await hashPassword(DEMO_PASSWORD),
    organizationName: 'Nordkraft Elektro GmbH',
    industry: 'Electrical components',
    country: 'Germany',
    plan: 'growth',
  });

  const second = await createWorkspace({
    email: 'ana@voltline.nl',
    fullName: 'Ana de Vries',
    passwordHash: await hashPassword(DEMO_PASSWORD),
    organizationName: 'Voltline Components BV',
    industry: 'Electrical components',
    country: 'Netherlands',
    plan: 'starter',
  });

  const internalUser = await db.one<{ id: string }>(
    `insert into users (email, full_name, password_hash, is_internal) values ($1, $2, $3, true) returning id`,
    ['operator@catalogos.io', 'Marek Nowak', await hashPassword('operator1234')],
  );
  await db.query(
    "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'admin') on conflict do nothing",
    [main.organization.id, internalUser!.id],
  );
  await db.query(
    "insert into organization_members (organization_id, user_id, role) values ($1, $2, 'admin') on conflict do nothing",
    [second.organization.id, internalUser!.id],
  );

  await db.query(
    `insert into validation_rules (organization_id, code, field, severity, rule_type, config, message)
     values (null, 'GLOBAL_EAN13', 'ean', 'warning', 'regex', $1::jsonb, 'EAN/GTIN must contain exactly 13 digits')
     on conflict do nothing`,
    [JSON.stringify({ pattern: '^\\d{13}$', example: '4012345000017' })],
  );
  await db.query(
    `insert into validation_rules (organization_id, code, field, severity, rule_type, config, message)
     values (null, 'GLOBAL_DESC_LENGTH', 'description', 'info', 'length', $1::jsonb, 'Descriptions shorter than 40 characters are weak for distributor listings')
     on conflict do nothing`,
    [JSON.stringify({ min: 40 })],
  );

  const project = await db.one<{ id: string }>(
    `insert into catalogue_projects (organization_id, name, description, created_by)
     values ($1, $2, $3, $4) returning id`,
    [
      main.organization.id,
      'Main catalogue 2026',
      'Consolidated electrical component catalogue prepared for European distributors.',
      main.user.id,
    ],
  );
  const refresh = await db.one<{ id: string }>(
    `insert into catalogue_projects (organization_id, name, description, created_by)
     values ($1, $2, $3, $4) returning id`,
    [
      main.organization.id,
      'MCB range refresh',
      'Revised miniature circuit breaker range with updated technical data.',
      main.user.id,
    ],
  );

  console.log('Ingesting catalogue files through the extraction pipeline…');
  await seedWorkspaceFiles(main.organization.id, project!.id, main.user.id, [
    { name: 'Circuit breakers', fileName: 'nordkraft-circuit-breakers-2026.xlsx', headers: MCB_HEADERS, rows: mcbs },
    { name: 'Devices and accessories', fileName: 'nordkraft-devices-2026.xlsx', headers: RCD_HEADERS, rows: devices },
  ]);

  // A second source with overlapping SKUs: creates genuine cross-document conflicts.
  await csvFile(
    main.organization.id,
    project!.id,
    main.user.id,
    'distributor-price-list-2025.csv',
    [
      'SKU;Product name;Brand;Rated voltage;Breaking capacity;Weight;Description',
      'NK-MCB-1P-16;Miniature circuit breaker 1P 16 A;Nordkraft;240 V;6 kA;110 g;Legacy distributor price list entry for the 16 A single-pole breaker.',
      'NK-MCB-2P-32;Miniature circuit breaker 2P 32 A;Nordkraft;400 V;6 kA;0.24 kg;Legacy distributor price list entry for the 32 A two-pole breaker.',
      'NK-MCB-3P-63;Miniature circuit breaker 3P 63 A;Nordkraft;400 V;10 kA;360 g;Legacy distributor price list entry for the 63 A three-pole breaker.',
    ].join('\n'),
  );

  await seedWorkspaceFiles(main.organization.id, refresh!.id, main.user.id, [
    {
      name: 'MCB refresh',
      fileName: 'nordkraft-mcb-refresh.xlsx',
      headers: MCB_HEADERS,
      rows: mcbs.slice(0, 4),
    },
  ]);

  console.log('Creating a manually duplicated record to exercise duplicate detection…');
  const duplicateSource = await db.one<{ id: string; project_id: string }>(
    "select id, project_id from products where organization_id = $1 and sku = 'NK-MCB-1P-10' limit 1",
    [main.organization.id],
  );
  if (duplicateSource) {
    await db.query(
      `insert into products (organization_id, project_id, sku, name, description, brand, category, status, completeness, confidence)
       values ($1, $2, 'NK-MCB-1P-10', 'Miniature circuit breaker 1P 10 A (duplicate entry)', 'Duplicate record created during a manual catalogue merge.', 'Nordkraft', 'Miniature circuit breaker', 'needs_review', 40, 0.8)`,
      [main.organization.id, duplicateSource.project_id],
    );
  }

  console.log('Running classification suggestions…');
  const products = await db.query<{ id: string }>('select id from products where organization_id = $1', [
    main.organization.id,
  ]);
  let classified = 0;
  for (const product of products) {
    const loaded = await loadProductForClassification(main.organization.id, product.id);
    if (!loaded) continue;
    const suggestion = suggestForProduct({
      name: loaded.product.name,
      description: loaded.product.description,
      category: loaded.product.category,
      brand: loaded.product.brand,
      attributes: loaded.attributes,
    });
    if (!suggestion) continue;
    await upsertSuggestion({
      organizationId: main.organization.id,
      productId: product.id,
      klass: suggestion.klass,
      confidence: suggestion.confidence,
      attributes: suggestion.attributes,
    });
    classified++;
    if (classified % 4 === 0) {
      await db.query("update classification_mappings set status = 'approved' where product_id = $1", [product.id]);
    }
  }

  console.log('Validating and approving a realistic subset…');
  for (const product of products) await validateProduct(main.organization.id, product.id);

  const approvable = await db.query<{ id: string }>(
    `select p.id from products p
      where p.organization_id = $1
        and p.sku <> ''
        and p.description <> ''
        and not exists (select 1 from validation_issues i where i.product_id = p.id and i.status = 'open' and i.severity = 'critical')
      order by p.sku limit 9`,
    [main.organization.id],
  );
  for (const p of approvable) {
    await db.query("update products set status = 'approved', approved_by = $1, approved_at = now() where id = $2", [
      main.user.id,
      p.id,
    ]);
    await db.query("update product_attributes set status = 'approved' where product_id = $1 and status <> 'rejected'", [
      p.id,
    ]);
    await refreshProductMetrics(main.organization.id, p.id);
  }

  // Second tenant: isolated, smaller data set.
  const secondProject = await db.one<{ id: string }>(
    `insert into catalogue_projects (organization_id, name, description, created_by)
     values ($1, 'Voltline catalogue', 'Compact connector and terminal range.', $2) returning id`,
    [second.organization.id, second.user.id],
  );
  await seedWorkspaceFiles(second.organization.id, secondProject!.id, second.user.id, [
    {
      name: 'Terminals',
      fileName: 'voltline-terminals.xlsx',
      headers: ['SKU', 'Product name', 'Description', 'Brand', 'Category', 'Rated current', 'Rated voltage', 'Connection cross-section', 'Material', 'Certifications'],
      rows: [
        ['VL-TB-1.5', 'Terminal block 1.5 mm²', 'Screwless terminal block for 1.5 mm² conductors.', 'Voltline', 'Terminal block', '17.5 A', '500 V', '1.5 mm²', 'Polyamide', 'CE'],
        ['VL-TB-6', 'Terminal block 6 mm²', 'Screwless terminal block for 6 mm² conductors, grey.', 'Voltline', 'Terminal block', '41 A', '800 V', '6 mm²', 'Polyamide', 'CE, RoHS'],
        ['VL-TB-10', 'Terminal block 10 mm²', 'Screwless terminal block for 10 mm² conductors, grey.', 'Voltline', 'Terminal block', '57 A', '800 V', '10 mm²', 'Polyamide', 'CE, RoHS'],
        ['VL-GLAND-M20', 'Cable gland M20 IP68', 'Nickel-plated brass cable gland, M20 thread, IP68.', 'Voltline', 'Cable gland', '', '', '6 mm²', 'Brass', 'CE'],
      ],
    },
  ]);

  console.log('Creating onboarding tasks…');
  await db.query(
    `insert into onboarding_tasks (organization_id, project_id, title, description, status, assignee_id, notes, customer_approved)
     values ($1, $2, $3, $4, 'in_progress', $5, $6, false)`,
    [
      main.organization.id,
      project!.id,
      'Initial catalogue review',
      'Review the first two extracted files, confirm category naming and resolve cross-document conflicts.',
      internalUser!.id,
      'Customer uses "Schutzschalter" internally; agreed to map to the English category labels.',
    ],
  );
  await db.query(
    `insert into onboarding_tasks (organization_id, project_id, title, description, status, assignee_id, notes, customer_approved)
     values ($1, $2, $3, $4, 'complete', $5, $6, true)`,
    [
      main.organization.id,
      project!.id,
      'Attribute mapping workshop',
      'Agreed the 18 core attributes for circuit breakers and wiring accessories.',
      internalUser!.id,
      'Signed off by Lena Fischer on the follow-up call.',
    ],
  );
  await db.query(
    `insert into onboarding_tasks (organization_id, project_id, title, description, status, assignee_id)
     values ($1, $2, $3, $4, 'blocked', $5)`,
    [
      second.organization.id,
      secondProject!.id,
      'Awaiting certified datasheets',
      'Distributor requires certified datasheets for the 10 mm² terminals before export.',
      internalUser!.id,
    ],
  );

  console.log('Producing one export for the history…');
  await runExport({
    organizationId: main.organization.id,
    userId: main.user.id,
    projectId: project!.id,
    format: 'xlsx',
  });

  await recordAudit(null, {
    organizationId: main.organization.id,
    actorId: main.user.id,
    action: 'workspace.seeded',
    entityType: 'organization',
    entityId: main.organization.id,
    metadata: { note: 'Demo catalogue generated through the extraction pipeline' },
  });

  const counts = await db.one<{ products: number; issues: number; files: number }>(
    `select
       (select count(*)::int from products where organization_id = $1) as products,
       (select count(*)::int from validation_issues where organization_id = $1 and status = 'open') as issues,
       (select count(*)::int from uploaded_files where organization_id = $1) as files`,
    [main.organization.id],
  );

  console.log('\nSeed complete.');
  console.log(`  Products: ${counts?.products}  Open issues: ${counts?.issues}  Files: ${counts?.files}`);
  console.log('  Sign in as demo@nordkraft.de / demo1234');
  console.log('  Internal operator: operator@catalogos.io / operator1234');
  await db.close();
}

await seed().catch(async (err) => {
  console.error('Seed failed:', err);
  await getDb().then((db) => db.close()).catch(() => undefined);
  process.exit(1);
});
