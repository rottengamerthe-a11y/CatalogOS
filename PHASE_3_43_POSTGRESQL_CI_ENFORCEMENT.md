# Phase 3.43 — PostgreSQL CI Enforcement

**Date:** 2026-12-24
**Repository:** `D:\CatalogOS`
**Verdict:** **VERIFIED (Phase 3.43 local enforcement scope)** — GitHub Actions CI enforcement is implemented, statically validated, and locally validated against a fresh disposable **PostgreSQL 17.9** cluster. All three live suites passed repeatedly through the exact CI commands and JSON-result verifier with `5/5`, `7/7`, and `12/12` tests, `0` skipped, `0` failed. **The workflow has not been executed on GitHub-hosted runners; remote CI execution is explicitly unverified.**

---

## 1. Initial repository state

Recorded before any Phase 3.43 edits. A copy of `git status --porcelain=v1` was saved outside the repository at `C:\Users\dell\AppData\Local\Temp\opencode\phase343-baseline-20261224-215942.txt`.

| Item | Value |
| --- | --- |
| Branch | `main` |
| HEAD | `4bdfeaca3415545a9c6a119547b8161f114d1b9a` (`feat(security): complete invitation lifecycle hardening`) |
| Position vs `origin/main` | `0` behind / `4` ahead |
| Tracked files modified | `52` |
| Untracked paths (status entries) | `151` |
| Total `git status --porcelain=v1` entries | `203` |
| Staged | `0` |
| Stash entries | `0` |
| `CATALOGOS_PG_TEST_URL` | unset |
| Git remote | `https://github.com/rottengamerthe-a11y/CatalogOS.git` |

The pre-existing modified and untracked work was preserved. No reset, clean, stash, staging, commit, push, deploy, or production application/migration change was performed. `apps/api/src/test/setup.ts` already had a pre-existing modification at baseline and was not changed in this phase. The three PostgreSQL test files were already untracked at baseline; only their gating/version-check wiring was updated. A post-verification snapshot at `C:\Users\dell\AppData\Local\Temp\opencode\phase343-after-verification-20261224-224350.txt` showed `207` status entries (`52` baseline modified files unchanged, `155` untracked entries): only `4` new status entries representing the `5` added files below, with `0` baseline entries removed.

---

## 2. Existing CI and test infrastructure findings

- **Existing CI:** no `.github` directory, no workflow YAML, no GitHub Actions or other CI configuration was present.
- **Platform choice:** repository remote is GitHub, so GitHub Actions was implemented using its PostgreSQL service-container support.
- **Workspace layout:** npm workspaces `packages/*` and `apps/*`; root `npm run typecheck` runs shared, API, and web TypeScript checks; `npm run test -w @catalogos/api` runs Vitest for the API.
- **Vitest configuration:** `apps/api/vitest.config.ts` already sets `fileParallelism: false`, `pool: 'forks'`, and `60s` test/hook timeouts. Test files therefore execute sequentially within a Vitest run.
- **API test setup:** `apps/api/src/test/setup.ts` forces `DATABASE_URL=''` and `NODE_ENV=test`, preserving the embedded PGlite path and preventing the repository root `.env` from injecting a remote database URL.
- **Initial tooling observations:** no local `docker`, `podman`, or `psql` was on `PATH`; PostgreSQL 17.9 was provisioned locally for validation from the EDB Windows binaries archive.
- **Windows-specific test behavior:** no `process.platform`/`win32` branches were found in `apps/api/src`; the suites use portable Node/PostgreSQL logic.

### Live PostgreSQL suites and skip behavior

Before the change, all three live suites gated their `describe` blocks with `describe.skipIf(!process.env.CATALOGOS_PG_TEST_URL?.trim())`:

| Suite | Tests | Database usage |
| --- | ---: | --- |
| `postgres-concurrency.test.ts` | `5` | Connects directly to the supplied database, runs migrations, seeds tenant/project/job fixtures, and intentionally leaves fixture rows. |
| `postgres-retry-state-machine.test.ts` | `7` | Runs production `buildApp()`/`getDb()` against the supplied database; uses global `claimNextJob`/`recoverExpiredJobs`; deletes jobs/files after each test per organization but leaves organization/user/project rows. |
| `postgres-migration-upgrade.test.ts` | `12` | Uses the supplied database as an admin/base connection, creates uniquely named `catalogos_342c_*` child databases, and drops them after each test/group. |

**Isolation conclusion:** the suites cannot safely share one PostgreSQL database. The concurrency suite leaves jobs/fixtures that would interfere with the retry suite's global job selection; the migration suite creates/drops its own child databases. The CI job therefore provisions **three dedicated databases**, one per live suite, and executes the suites **sequentially**. This avoids sharing unsafe global state and makes test order irrelevant.

### Baseline full API suite with PostgreSQL URL absent

Command: `npm run test -w @catalogos/api -- --reporter=json --outputFile=<temp>` with `CATALOGOS_PG_TEST_URL` absent, `CATALOGOS_REQUIRE_POSTGRES=0`, and `NO_COLOR=1`.

Result: **40 files, 649 total tests, 621 passed, 0 failed, 28 skipped, 0 todo, `success=true`** (wall duration `578.58s` on local Windows).

The `28` skips were:

- `24` expected live-PostgreSQL tests skipped by their opt-in gate: concurrency `5`, retry `7`, migration `12`.
- `4` pre-existing optional PDF-fixture skips: `pdf-entity-pipeline.test.ts` (`2`), `pdf-entity-matrix.test.ts` (`1`), `pdf-entity-orchestrator.test.ts` (`1`).

This confirms ordinary local runs without `CATALOGOS_PG_TEST_URL` keep the existing skip-when-absent behavior and PGlite path.

---

## 3. Workflow architecture and rationale

Added `.github/workflows/ci.yml` with triggers `push`, `pull_request`, and `workflow_dispatch`, read-only repository permissions, and concurrency cancellation per workflow/ref.

### Job `quality`

- Runs on `ubuntu-latest`, Node `22`, timeout `30` minutes.
- Job env sets `CATALOGOS_PG_TEST_URL: ''` and `CATALOGOS_REQUIRE_POSTGRES: '0'` so the ordinary API suite keeps its local/PGlite behavior and does not attempt live PostgreSQL connections.
- Steps: `actions/checkout@v4`, `actions/setup-node@v4` (npm cache), `npm ci`, `npm run typecheck`, `npm run test -w @catalogos/api`.

### Job `postgres-integration`

- Runs on `ubuntu-latest`, Node `22`, timeout `20` minutes.
- Uses a GitHub Actions service container:
  - `image: postgres:17`
  - User `catalogos_bootstrap`, database `postgres`
  - Port mapping `5432:5432`
  - Readiness health check: `pg_isready -U catalogos_bootstrap -d postgres`, interval `5s`, timeout `5s`, retries `24`
- Job env contains only loopback host/port and `NO_COLOR`; bootstrap credentials are scoped to the setup step so live test steps do not inherit the bootstrap password.
- Steps:
  1. Checkout, Node `22`, `npm ci`.
  2. `node scripts/ci/setup-postgres.mjs`.
  3. Three sequential live-suite steps, each with `CATALOGOS_REQUIRE_POSTGRES=1` and only its dedicated `CATALOGOS_PG_TEST_URL` from the setup step output.

### Why two jobs and three databases

- TypeScript checks and the ordinary API suite do not need PostgreSQL and run in `quality` without database access.
- Live suites run in a separate job with fresh PostgreSQL 17 service containers, generated credentials, and no connection to Supabase or production.
- Each live suite owns its own database; migration child databases remain isolated within `catalogos_ci_migrations`. No live suite shares global job rows with another suite.
- Suites run one step at a time, and Vitest already disables file parallelism.

---

## 4. PostgreSQL service, bootstrap, credentials, and fail-loud controls

### `scripts/ci/setup-postgres.mjs`

The setup script:

1. Refuses non-loopback `CI_POSTGRES_HOST` values (`127.0.0.1`, `localhost`, `::1` only).
2. Validates port and required bootstrap settings.
3. Retries the bootstrap connection up to `30` attempts with a `5s` connect timeout, so a starting service is awaited rather than raced.
4. Queries `server_version`/`server_version_num` and fails unless the server is PostgreSQL 17.x (`170000 <= version_num < 180000`).
5. Generates a cryptographically random 32-byte hex password (`randomBytes(32).toString('hex')`) for the per-run `catalogos_ci` test role.
6. Creates/updates `catalogos_ci` as a disposable superuser with `CREATEDB`, drops/recreates the three fixed dedicated databases with `WITH (FORCE)`, and verifies a real connection to each database using the generated credentials.
7. Verifies role attributes and writes `url_concurrency`, `url_retry`, and `url_migrations` to `GITHUB_OUTPUT` only after successful verification.
8. Registers `::add-mask::` commands under GitHub Actions for the bootstrap password, generated password, and all three connection URLs; non-masking summary output contains only server version, role name, and database names.

**Role privilege finding during local validation:** the first local attempt used a non-superuser `CREATEDB` role. All 12 migration assertions passed, but the advisory-lock group's cleanup failed loudly when `DROP DATABASE ... WITH (FORCE)` could not terminate a PostgreSQL autovacuum backend owned by the bootstrap superuser. Because the migration suite must reliably terminate connections and drop its temporary databases, the CI test role was changed to a **disposable superuser** inside the loopback-only CI cluster (consistent with the Phase 3.42C note that the throwaway role was superuser). No test assertions or cleanup behavior were weakened. The final local role query confirmed `catalogos_ci|t|t|t|f` (`rolsuper=true`, `rolcreatedb=true`, `rolcanlogin=true`, `rolbypassrls=false` attribute; superuser bypasses RLS).

### Credential handling

- The bootstrap login password is generated per run from GitHub run identifiers and exists only in the ephemeral service container and setup step environment. It is not written to repository files, logs, outputs, or artifacts.
- The test role password is 32 random bytes and is different on every setup run; setup #2 in local validation confirmed password rotation.
- Connection URLs are written only to `GITHUB_OUTPUT`, masked under `GITHUB_ACTIONS=true`, and passed individually to the corresponding live test step. Test steps never receive the bootstrap password.
- Local validation confirmed normal setup stdout contained no password or URL; under simulated `GITHUB_ACTIONS=true`, exactly `5` `::add-mask::` lines were emitted and no credential or URL appeared in non-mask output. The failed-connection test also produced no secret leak and left no output file.

### `apps/api/src/test/postgres-test-url.ts`

```ts
export function resolvePostgresTestUrl(): string | undefined {
  const url = process.env.CATALOGOS_PG_TEST_URL?.trim();
  if (url) return url;
  if (process.env.CATALOGOS_REQUIRE_POSTGRES === '1') {
    throw new Error(
      'CATALOGOS_PG_TEST_URL must be set when CATALOGOS_REQUIRE_POSTGRES=1; refusing to skip live PostgreSQL tests.',
    );
  }
  return undefined;
}
```

- All three live suites now call `resolvePostgresTestUrl()`.
- Without `CATALOGOS_REQUIRE_POSTGRES=1`, an absent URL returns `undefined` and the suite skips exactly as before.
- In CI live steps (`CATALOGOS_REQUIRE_POSTGRES=1`), a missing/blank URL throws at collection time instead of skipping.
- The concurrency suite also gained an explicit PostgreSQL 17 version assertion; retry and migration suites already asserted PostgreSQL 17.

### `scripts/ci/verify-vitest-results.mjs`

Vitest exits `0` when tests skip, so every live CI step runs targeted Vitest with `--reporter=json --outputFile="$RUNNER_TEMP/..."` and then invokes the verifier:

- Requires exactly one result matching the target suite path.
- Requires `report.success === true`, zero failed tests/suites, zero pending/skipped tests, zero todo tests, and suite status `passed`.
- Requires the exact expected assertion count (`5`, `7`, or `12`) and every assertion status `passed`.
- Fails with a `::error::` message naming any skipped/non-passed assertions if enforcement is violated.

---

## 5. Exact CI commands and suites

Workflow commands (from `.github/workflows/ci.yml`):

```yaml
# quality
npm ci
npm run typecheck
npm run test -w @catalogos/api

# postgres-integration
node scripts/ci/setup-postgres.mjs

# concurrency
npm run test -w @catalogos/api -- --run --reporter=json --outputFile="$result" src/__tests__/postgres-concurrency.test.ts
node scripts/ci/verify-vitest-results.mjs --file "$result" --suite "src/__tests__/postgres-concurrency.test.ts" --expected-tests 5

# retry state machine
npm run test -w @catalogos/api -- --run --reporter=json --outputFile="$result" src/__tests__/postgres-retry-state-machine.test.ts
node scripts/ci/verify-vitest-results.mjs --file "$result" --suite "src/__tests__/postgres-retry-state-machine.test.ts" --expected-tests 7

# migration upgrade
npm run test -w @catalogos/api -- --run --reporter=json --outputFile="$result" src/__tests__/postgres-migration-upgrade.test.ts
node scripts/ci/verify-vitest-results.mjs --file "$result" --suite "src/__tests__/postgres-migration-upgrade.test.ts" --expected-tests 12
```

Output-to-env wiring was verified per step:

| Step | Output key | Database | Expected tests |
| --- | --- | --- | ---: |
| Live PostgreSQL concurrency suite | `url_concurrency` | `catalogos_ci_concurrency` | `5` |
| Live PostgreSQL retry state-machine suite | `url_retry` | `catalogos_ci_retry` | `7` |
| Live PostgreSQL migration upgrade suite | `url_migrations` | `catalogos_ci_migrations` | `12` |

Each step sets `CATALOGOS_REQUIRE_POSTGRES: '1'` and only its own `CATALOGOS_PG_TEST_URL` output.

---

## 6. Validation evidence

### Static and syntax validation

| Check | Result |
| --- | --- |
| `actionlint` v1.7.12 on `.github/workflows/ci.yml` | passed, exit `0`, no findings |
| YAML parse + structural assertions (PyYAML) | passed: jobs, service image/health check, env scoping, output wiring, expected counts, verifier commands |
| `node --check scripts/ci/setup-postgres.mjs` | passed |
| `node --check scripts/ci/verify-vitest-results.mjs` | passed |
| `npm ci --dry-run --ignore-scripts --no-audit --no-fund` | passed (`up to date`) |
| `npm run typecheck` | passed: shared, API, web TypeScript checks, `0` errors |
| Verifier against a real all-skipped concurrency JSON report | failed as intended, exit `1`, reported `pending/skipped tests=5` and listed skipped assertions |
| Verifier against a JSON report missing the target suite | failed as intended, exit `1`, `found 0. The suite may not have run.` |
| Enforced missing URL (`CATALOGOS_REQUIRE_POSTGRES=1`, URL unset) | failed as intended, exit `1`, `CATALOGOS_PG_TEST_URL must be set ... refusing to skip live PostgreSQL tests.` |

### Local PostgreSQL 17.9 environment

- Archive: EDB PostgreSQL 17.9 Windows x64 binaries, size `334313473` bytes, SHA-256 `e4b31879202d87894375eee6cfc88adf5afbb030687a3674361d78e427357f24` verified.
- Server: **PostgreSQL 17.9** (`server_version_num = 170009`), fresh cluster under a temporary directory outside the repository, listening only on `127.0.0.1:55435`, generated throwaway bootstrap password, `scram-sha-256`.
- Setup #1 stdout (no credentials/URLs): `PostgreSQL 17.9 ready; bootstrapped role catalogos_ci and databases catalogos_ci_concurrency, catalogos_ci_retry, catalogos_ci_migrations.`
- Role after setup: `catalogos_ci|t|t|t|f`; all three databases owned by `catalogos_ci`; `0` public tables in each fresh database.
- Connection-unavailable test (`127.0.0.1:55436` closed): exit `1` after `29.6s`, message `PostgreSQL CI service did not become reachable (ECONNREFUSED) ...`, no `GITHUB_OUTPUT` written, no secret printed.

### Live PostgreSQL suite results (exact CI commands)

All runs used the CI verifier with the expected count and produced `0` skipped and `0` failed.

| Run | Order/context | Suite | Passed | Skipped | Failed | Verifier duration |
| --- | --- | --- | ---: | ---: | ---: | ---: |
| 1 | Fresh setup #1, pass 1 | `postgres-concurrency.test.ts` | `5/5` | `0` | `0` | `2.37s` |
| 2 | Fresh setup #1, pass 1 | `postgres-retry-state-machine.test.ts` | `7/7` | `0` | `0` | `0.60s` |
| 3 | Fresh setup #1, pass 1 | `postgres-migration-upgrade.test.ts` | `12/12` | `0` | `0` | `9.67s` |
| 4 | Same databases, pass 2 reversed order | `postgres-migration-upgrade.test.ts` | `12/12` | `0` | `0` | `8.45s` |
| 5 | Same databases, pass 2 reversed order | `postgres-retry-state-machine.test.ts` | `7/7` | `0` | `0` | `0.62s` |
| 6 | Same databases, pass 2 reversed order | `postgres-concurrency.test.ts` | `5/5` | `0` | `0` | `2.45s` |
| 7 | Setup #2 reset + rotated password | `postgres-concurrency.test.ts` | `5/5` | `0` | `0` | `2.43s` |

Total final live validation: **7 suite executions, 53 test executions, 53 passed, 0 failed, 0 skipped**.

Setup #2 ran with `GITHUB_ACTIONS=true`, exercised the existing-role update branch, emitted `5` `::add-mask::` lines, rotated the generated password, reset all three databases to `0` public tables, and reported no credential in non-mask output.

### Cleanup and repeatability evidence

After every suite execution, admin queries confirmed:

- `leftover_342c_dbs=0`
- `test_backends=0`
- `advisory_locks=0`

Observed row state inside the dedicated databases (demonstrating isolation and reset behavior):

| Checkpoint | Concurrency DB `[orgs, projects, jobs]` | Retry DB `[orgs, projects, jobs, files]` | Migration base DB public tables |
| --- | --- | --- | ---: |
| After pass 1 | `1,1,5` | `2,2,0,0` | `0` |
| After pass 2 (same DBs) | `2,2,10` | `4,4,0,0` | `0` |
| After setup #2 reset + fresh concurrency | `1,1,5` | `0` public tables | `0` |

The concurrency suite intentionally leaves fixture rows, and the retry suite leaves tenant/user/project rows while cleaning jobs/files per test. Because every suite has its own dedicated database and CI recreates all three databases on each job run, these rows cannot leak across suites or across CI runs; repeated runs on the same databases still passed without ordering assumptions. Setup #2 empirically confirmed all three databases return to empty state.

### Final local teardown

- PostgreSQL stopped cleanly with `pg_ctl -D <temp>/data -m fast stop` (exit `0`).
- `0` `postgres.exe` processes, no listener on port `55435`.
- Temporary PostgreSQL binaries/data/logs, validation scripts, generated-output files, JSON reports, and logs containing masked/generated URLs were deleted.
- `CATALOGOS_PG_TEST_URL` is unset at Process, User, and Machine scope.
- No Supabase or production database was contacted.

---

## 7. Files changed

**Added:**

- `.github/workflows/ci.yml` — two-job GitHub Actions CI workflow with PostgreSQL 17 service container, bootstrap, live suites, and verifier enforcement.
- `scripts/ci/setup-postgres.mjs` — loopback/version/readiness validation, generated disposable role/password, three dedicated databases, masked GitHub outputs.
- `scripts/ci/verify-vitest-results.mjs` — strict Vitest JSON result/count/skip/failure enforcement.
- `apps/api/src/test/postgres-test-url.ts` — shared local-skip / CI-fail-loud connection URL resolver.
- `PHASE_3_43_POSTGRESQL_CI_ENFORCEMENT.md` — this report.

**Modified (baseline untracked test files):**

- `apps/api/src/__tests__/postgres-concurrency.test.ts` — uses `resolvePostgresTestUrl()` and asserts PostgreSQL 17.
- `apps/api/src/__tests__/postgres-retry-state-machine.test.ts` — uses `resolvePostgresTestUrl()`.
- `apps/api/src/__tests__/postgres-migration-upgrade.test.ts` — uses `resolvePostgresTestUrl()`.

**Not changed:** production application source, `supabase/migrations/*.sql`, package manifests or `package-lock.json`, and all pre-existing tracked/untracked work (including the baseline modification to `apps/api/src/test/setup.ts`). No staging, commits, pushes, or deployments were performed.

---

## 8. Remaining limitations and unverified items

- **Remote GitHub Actions execution was not performed or verified.** There is no claim that the workflow has passed on GitHub-hosted Ubuntu runners. Local validation used Windows PostgreSQL 17.9 binaries; the actual `postgres:17` Docker service container, Ubuntu runner health check, and GitHub-hosted execution time remain to be confirmed by a real workflow run.
- **Service-container bootstrap password:** GitHub service containers start before repository steps, so the bootstrap password is a per-run value derived from public run identifiers (not a repository secret), scoped to the ephemeral loopback service and setup step only. The actual test-role password passed to suites is cryptographically random per setup and masked. A future deployment could replace the bootstrap value with a runner-generated mechanism or configured secret if required by repository policy.
- **Role privilege:** the generated `catalogos_ci` role is a superuser inside the disposable loopback CI cluster because migration-suite cleanup force-drops temporary databases and must terminate connections/autovacuum backends. The setup script refuses non-loopback hosts, and the database URLs are per-run and masked; it must only be pointed at dedicated disposable clusters.
- **Dedicated DB row cleanup:** concurrency and retry suites leave some tenant/fixture rows inside their own dedicated databases during a job (retry cleans jobs/files per test; migration drops all child databases). CI isolation relies on one dedicated database per suite plus fresh database creation per job, verified by setup #2 resetting all databases to empty.
- **Quality job skips live suites by design:** the ordinary API suite in `quality` reports `28` skips (`24` live + `4` optional PDF fixtures) because PostgreSQL is not provided to that job. The separate `postgres-integration` job is the enforcement path for the `24` live tests, and `verify-vitest-results.mjs` rejects any skip there. The `4` optional PDF fixture skips are pre-existing and outside Phase 3.43 scope.
- **Local full API suite duration:** `578.58s` on Windows; the workflow timeout is `30` minutes. GitHub Linux runner duration was not measured.
- **No Supabase/production connections:** the workflow only targets loopback PostgreSQL in the service container. No Supabase recovery, deployment, documentation cleanup, or Git commit was performed.

---

## 9. Scoped verdict

**VERIFIED (Phase 3.43 local CI enforcement scope).**

- CI workflow YAML/expressions, service configuration, env wiring, expected test counts, and secret-redaction behavior were validated; `actionlint`, structural assertions, `node --check`, `npm ci --dry-run`, and repository typecheck passed.
- Local PostgreSQL 17.9 validation exercised the exact bootstrap script, exact live-suite Vitest commands, and strict result verifier: **53/53 test executions passed across 7 suite runs, 0 skipped, 0 failed**, in both forward and reversed order and after password rotation/database reset.
- Mandatory live execution fails loudly on missing URL, unexpected skips, unreachable database, incompatible PostgreSQL version (script check plus per-suite assertions), migration failures, and cleanup failures.
- **Remote GitHub Actions execution remains unverified** and must be confirmed by an actual CI run before claiming remote pipeline success.
