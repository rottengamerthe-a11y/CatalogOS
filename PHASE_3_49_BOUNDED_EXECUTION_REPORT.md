# Phase 3.49 — Bounded Execution & Runtime Resilience

**Repository:** `D:\CatalogOS`  
**Isolated Worktree:** `D:\CatalogOS-phase-3.49-runtime-resilience`  
**Branch:** `phase-3.49-bounded-execution` (based on Phase 3.48 commit `6c0b0bc813161d8e89b004a1859aace3aecd0a51`)

---

## 1. Architecture Audit Summary

### A. Worker Execution (`worker.ts`, `jobRunner.ts`)
- Jobs begin execution in `runIngestionJob()` after atomic DB claim (`status = 'processing'`, `worker_id`, `lease_expires_at`).
- Previously, `getStorage().get()`, `parseDocumentMetadata()`, and `extractFromBuffer()` had no overall execution deadline; a hung operation could run indefinitely while `renewJobLease()` kept extending the 60s lease.
- **Non-cancellable operations:** Synchronous JS CPU loops inside `pdfjs-dist` parsing/table assembly cannot be preempted mid-tick by `AbortSignal`. Racing async steps (`raceWithExecution`) + `performance.now() >= deadlineMonotonic` checks in `assertOwned()` bound worker wait time and prevent any late DB writes via existing `assertJobOwnershipInTx()` fencing.

### B. Database Execution (`db/index.ts`)
- `createPostgresPool()` previously set `connectionTimeoutMillis` (`5,000` ms) and `max: 10`, with no server-side `statement_timeout`, `idle_in_transaction_session_timeout`, or `idleTimeoutMillis`.
- `checkPostgresPoolReadiness()` already overrides `statement_timeout` locally (`SET LOCAL statement_timeout = ${remainingSet}`) inside its `BEGIN` transaction, preserving its 2,000 ms deadline.
- `db.transaction()` previously called `client.release()` even when `ROLLBACK` failed; now sets `destroyClient = true` and calls `client.release(destroyClient)`.

### C. Frontend Error Handling (`main.tsx`)
- `<App />` previously rendered without a React Error Boundary; an uncaught render exception crashed the entire SPA to a blank page.

---

## 2. Implementation Changes

### Environment Configuration (`apps/api/src/env.ts`)
- `JOB_EXECUTION_TIMEOUT_MS` → `env.jobExecutionTimeoutMs`: default `600_000` ms (10 minutes), bounded `[1_000, 3_600_000]`.
- `DB_STATEMENT_TIMEOUT_MS` → `env.dbStatementTimeoutMs`: default `30_000` ms (30 seconds), bounded `[1_000, 300_000]`.
- `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` → `env.dbIdleInTransactionTimeoutMs`: default `60_000` ms (60 seconds), bounded `[5_000, 300_000]`.
- `DB_POOL_IDLE_TIMEOUT_MS` → `env.dbPoolIdleTimeoutMs`: default `30_000` ms (30 seconds), bounded `[1_000, 300_000]`.

### Worker Execution Bounds (`apps/api/src/services/jobRunner.ts`, `worker.ts`)
- Added `JobExecutionTimeoutError` and `executionTimeoutMs` option (`RunIngestionOptions`, `StartWorkerOptions`).
- Enforced a non-resetting monotonic deadline (`performance.now() + executionTimeoutMs`) and execution-scoped `AbortController` (`executionController`), cleaning up `executionTimer` and external abort listeners in `finally`.
- Distinguished `JobExecutionTimeoutError` (marks job `failed` with safe message `'The ingestion job exceeded the maximum execution time limit'` only if still owned, releases `worker_id`/`lease_expires_at`, preserves `recovery_attempts`, remains manually retryable) from `JobShutdownAbortError` (leaves job `processing` for lease recovery) and `JobOwnershipLostError`.

### PostgreSQL Pool Bounds & Error Mapping (`apps/api/src/db/index.ts`, `lib/errors.ts`, `app.ts`)
- Passed `statement_timeout`, `idle_in_transaction_session_timeout`, `idleTimeoutMillis`, and `connectionTimeoutMillis` to `new pg.Pool(...)`.
- Added `await tx.exec('set local statement_timeout = 0')` inside `migrate()`'s advisory-locked DDL transaction so migrations are never killed by ordinary query timeouts.
- Updated `db.transaction()` to pass `client.release(destroyClient)` (`destroyClient = true` when `ROLLBACK` fails).
- Added `isStatementTimeoutError()` (`57014`) in `lib/errors.ts` and mapped `57014` to HTTP `504` in `app.ts`.

### Frontend Error Recovery (`apps/web/src/components/ErrorBoundary.tsx`, `apps/web/src/main.tsx`)
- Added `ErrorBoundary` wrapping `<App />` in `main.tsx` with `Try again` and `Reload page` recovery actions.

### Regression Tests Added
- `apps/api/src/__tests__/bounded-execution.test.ts` (5 tests)
- `apps/web/src/components/ErrorBoundary.test.tsx` (1 test)

---

## 3. Verification Results (`D:\CatalogOS-phase-3.49-runtime-resilience`)

| Check | Command | Exact Result |
|---|---|---|
| Repository TypeScript | `npm run typecheck` (`shared`, `api`, `web`) | **0 errors** |
| Frontend Vitest | `npm run test -w @catalogos/web` | **10 files passed (10), 52 tests passed (52), 0 skipped, 0 failed** (`20.93s`) |
| Frontend Production Build | `npm run build -w @catalogos/web` | **Succeeded** (`1762` modules, `10.81s`) |
| Focused Worker & DB Suites | `npm run test -w @catalogos/api -- --run src/__tests__/bounded-execution.test.ts ...` | **6 files passed (6), 45 tests passed (45), 0 failed** (`101.85s`) |
| Full API Vitest Suite | `npm run test -w @catalogos/api -- --run` | **41 passed \| 3 skipped (44 files), 636 passed \| 28 skipped (664 tests), 0 failed** (`610.98s`; 3 real-PostgreSQL suites skipped locally because `CATALOGOS_PG_TEST_URL` is unset, plus 4 pre-existing skipped PDF tests) |
| `git diff --check` | `git diff --check` | **0 whitespace errors** |

---

## 4. Residual Risks & Limitations

- Synchronous CPU-bound loops inside `pdfjs-dist` cannot be preempted mid-tick by `AbortSignal` without child-process isolation; once control returns or `raceWithExecution` fires, `assertOwned()` and DB fencing prevent stale writes.
- Real PostgreSQL `statement_timeout` (`57014`) execution and `idle_in_transaction_session_timeout` were verified via `pg.Pool` option inspection and `57014` HTTP error-handler tests; live PostgreSQL `57014` execution awaits hosted CI / `CATALOGOS_PG_TEST_URL`.
- Changes in `D:\CatalogOS-phase-3.49-runtime-resilience` are uncommitted locally; original `D:\CatalogOS` (`main` at `4bdfeaca3415545a9c6a119547b8161f114d1b9a`), `D:\CatalogOS-phase-3.46-ci`, and `D:\CatalogOS-phase-3.48-integration` remain untouched.

---

## Final Verdict

**VERIFIED WITH LIMITATIONS** *(All local API, Web, TypeScript, and `git diff --check` gates passed; live PostgreSQL `57014` and hosted CI execution await commit/push authorization).*
