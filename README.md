# CatalogOS

CatalogOS turns manufacturer spreadsheets, price lists and PDF datasheets into validated, distributor-ready product catalogues. It is built for electrical-component manufacturers where a wrong voltage or breaking capacity is a safety problem, not a formatting issue.

The product promise is narrow and deliberate:

- **Extract** product records from XLSX/CSV/PDF/ZIP sources.
- **Trace** every value back to the exact sheet, row, cell or PDF page it came from.
- **Validate** missing required fields, duplicates, unit conflicts and cross-document contradictions.
- **Classify** products against ETIM classes with visible feature gaps.
- **Publish** only human-approved products, with a downloadable report for everything excluded.

Fields that are absent in the source stay absent. CatalogOS never invents a technical value to fill a gap.

---

## Stack

| Layer | Technology |
| --- | --- |
| Web | React 18, TypeScript, Vite, Tailwind CSS, React Router, TanStack Query |
| API | Node 20+, TypeScript, Fastify 5, Zod |
| Database | PostgreSQL — embedded PGlite for zero-setup local use, Supabase/Postgres in production |
| Files | Local disk with signed HMAC links, or Supabase Storage |
| Auth | Local JWT (HS256, scrypt passwords). Supabase Auth is **not supported** in this release. |
| Extraction | Deterministic first (ExcelJS, PDF text layer); optional OpenAI/Anthropic fallback for unparsed PDF pages |
| Background work | In-process ingestion queue with persisted job state and retries |

Monorepo layout:

```
apps/api                 Fastify REST API, worker, migrations runner
apps/web                 React single-page application
packages/shared          Domain types, Zod schemas, attribute dictionary
supabase/migrations      PostgreSQL schema, RLS policies, seed-independent DDL
```

---

## Quick start

```bash
git clone <repo> catalogos
cd catalogos
npm install

# Optional: allow the esbuild postinstall scripts if npm blocked them
npm install-scripts approve esbuild

npm run db:reset     # create the embedded Postgres schema
npm run db:seed      # generate demo data through the real extraction pipeline
npm run dev          # API on :4000, web on :5173
```

Open <http://localhost:5173>.

With no configuration the API uses an embedded Postgres database in `apps/api/.var`, local file storage and deterministic extraction. No cloud account is required.

### Demo accounts

The seed creates three accounts. All demo data is fictional.

| Email | Password | Workspace | Role |
| --- | --- | --- | --- |
| `demo@nordkraft.de` | `demo1234` | Nordkraft Elektro GmbH | owner |
| `ana@voltline.nl` | `demo1234` | Voltline Components BV (second tenant) | owner |
| `operator@catalogos.io` | `operator1234` | Nordkraft & Voltline, plus the CatalogOS onboarding desk | admin / internal |

The seeded Nordkraft workspace contains 24 products across four source files, deliberately including duplicate SKUs, cross-document conflicts, missing required fields, naming issues and low-confidence values, plus one successful Excel export.

### Useful commands

```bash
npm run dev                 # run API and web together
npm run dev:api             # API only
npm run dev:web             # web only
npm run typecheck           # all workspaces
npm run build               # typecheck and produce the production web build
npm test                    # API integration tests (vitest)
npm run db:reset -w @catalogos/api
npm run db:seed -w @catalogos/api
```

`db:reset` refuses to run when `DATABASE_URL` is set, so it cannot wipe a hosted database by accident.

---

## Configuration

Copy `.env.example` to `.env` at the repository root. The API loads it automatically, and explicit environment variables always win.

The defaults are intentionally zero-service. The settings that matter for production:

| Variable | Purpose |
| --- | --- |
| `NODE_ENV` | **Required.** One of `development`, `test`, `staging`, `production`. Unset or unknown values refuse startup. |
| `DATABASE_URL` | Postgres/Supabase connection string. When set, the `pg` driver replaces PGlite. |
| `AUTH_SECRET` | HMAC secret for local JWTs and signed download links. Required (32+ characters, non-placeholder) in `staging` and `production`. |
| `AUTH_MODE` | Must be `local`. `supabase` is rejected at startup because Supabase Auth support is incomplete. |
| `STORAGE_DRIVER` | `local` or `supabase` (file storage only; independent of authentication). |
| `SUPABASE_URL` | Project URL, used by Supabase Storage. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-side storage access when using Supabase Storage. |
| `AI_PROVIDER` | `local` (default), `openai` or `anthropic`. |
| `MAX_UPLOAD_MB` | Per-file upload limit (default 50 MB). |

The `dev`, `db:seed` and `db:reset` scripts set `NODE_ENV=development` when it is not already set. The `start` script sets `NODE_ENV=production`. Never rely on an unset `NODE_ENV`: the API refuses to start rather than falling back to the development secret.

### Production with Postgres / Supabase database and storage

1. Apply all migrations in order (`0001_init.sql`, `0002_session_versioning.sql`, `0003_invitations.sql`) with the Supabase CLI or SQL editor. The schema includes tenant-scoped RLS policies.
2. Set `NODE_ENV=production`, `DATABASE_URL`, a unique `AUTH_SECRET` of 32+ characters, `AUTH_MODE=local`, and (if you use Supabase Storage) `STORAGE_DRIVER=supabase`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_STORAGE_BUCKET`.
3. Create the storage bucket referenced by `SUPABASE_STORAGE_BUCKET`.
4. Start the API with `npm run start -w @catalogos/api` behind your process manager. The script sets `NODE_ENV=production`; if you launch Node directly, set it yourself.

**Authentication:** the API owns local email/password authentication and issues its own HS256 JWTs. Supabase Auth (JWKS-verified Supabase tokens) is not implemented consistently yet, so `AUTH_MODE=supabase` is refused at startup instead of silently issuing incompatible local tokens. Do not configure a Supabase Auth client for the bundled web app.

**Invitations:** member invitations are single-use, expire after 7 days, and are bound to the invited email and role. `POST /api/members/invite` returns the raw token once for out-of-band delivery (no email is sent); the database stores only its SHA-256 hash. Accounts that already have a password are added directly and never receive a token, so an invitation can never reset a live password. Upgrading from a build that issued signed JWT invite links invalidates any unused links: re-invite those people.

### AI provider layer

Extraction does not depend on an LLM. Spreadsheet headers are mapped through the attribute dictionary and aliases, values are normalised and unit-converted deterministically, and PDFs are parsed from their text layer.

If `AI_PROVIDER=openai` or `anthropic` is configured, the provider is only called for PDF pages the deterministic parser cannot read. AI-sourced values are capped at 0.85 confidence, marked `suggested`, and always appear in the review queue. The provider interface is isolated in `apps/api/src/providers`, so another vendor can be added without touching ingestion.

---

## How the hard rules are enforced

**No fabricated values.** The extractor only emits attributes for non-blank source cells. Numeric fields without a number (for example a cell containing just `V`) are dropped with a warning rather than stored. Manual edits are attributed to a user in the audit log. Gaps remain gaps.

**Source traceability.** `product_sources` stores the file, locator (`sheet`, `row`, `column`, `cell` or `page`), the raw source text and a confidence score. The product detail page shows the file and locator beside each attribute, and the sources tab lists every reference.

**Cross-document conflicts.** If the same SKU appears in two files with different values, both values are preserved and a `critical` `CONFLICT_SPEC` (or `CONFLICT_FIELD`) issue is raised. Nothing is silently overwritten.

**Validation.** Missing required fields, duplicate SKUs within a project, unit mismatches, numeric ranges, enum checks and naming problems generate issues with severity. Human reviewers accept (optionally applying a suggested correction) or dismiss each issue.

**Export gating.** Only products with status `approved` and no open critical issues enter an export. Excluded products produce a CSV validation report. If no product passes, the export job is recorded as `failed` with an explanation instead of producing an empty file.

**Tenant isolation.** Every query is scoped by `organization_id`, backed by RLS policies in the migration. Tenant isolation and retention of foreign-key references are covered by integration tests.

**Human sign-off.** Product approval and classification approval are role-gated. Managed-onboarding tasks cannot be completed until the customer approves the technical data.

---

## What the app contains

- **Overview** — readiness metrics, completeness, validation pass rate, recent uploads and exports, next actions.
- **Projects** — per-initiative source documents, extraction jobs with progress, retry and reprocess, issue summary.
- **Products** — dense filterable table: status, category, issue filter, classification filter, sorting, pagination, bulk approve/reject/category/delete.
- **Product record** — editable identity fields, grouped attributes with source locators and confidence, inline correction, issue review, ETIM mapping, source references and audit history.
- **Validation** — issue queue by severity, rule and status, with suggested-correction review.
- **Classification** — ETIM suggestions, batch classification, class picker, feature-gap analysis and approval workflow.
- **Exports** — XLSX/CSV/JSON builder, saved column templates, publishing gate, job history, file and error-report downloads.
- **Managed onboarding** — customer request flow, progress, specialist notes and customer approval.
- **Settings** — organization profile, team roles, plan usage, validation rules, audit log.
- **Internal onboarding desk** — restricted to CatalogOS staff: customer portfolio, files, issues, subscription, tasks and specialist assignment.

---

## ETIM licensing

The bundled ETIM dataset is a **small, clearly labelled development sample** (`ETIM_DATASET_META.licensed = false`, version `sample-0.1`). It is not a licensed ETIM release and must not be used to publish production classification data.

Before production, replace the dataset in `apps/api/src/services/etim/data.ts` with a licensed ETIM release and confirm the xChange exchange rules for your target market. The UI surfaces the unlicensed state as a warning on the classification page.

---

## Tests

```bash
npm test
```

The integration suite builds the real Fastify app against an isolated embedded Postgres and verifies:

- cross-tenant reads return 404 or empty sets;
- blank source cells and bare-unit cells do not fabricate values;
- unit normalisation and raw-value retention;
- conflicting values across two documents raise a critical issue and keep both source references;
- unapproved products block export, and approved products produce a downloadable file;
- several findings on one product are counted once when reporting excluded products.

---

## MVP boundaries

Out of scope by design: ERP/PLM integration, inventory, orders, marketplace listings, pricing engines, image generation, supplier onboarding portals and multi-language catalogue generation. Export templates cover column selection and format; they are not a full PIM data model editor.
