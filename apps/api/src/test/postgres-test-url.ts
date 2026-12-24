/**
 * Resolves the real-PostgreSQL test connection for the opt-in integration suites.
 *
 * Local runs without CATALOGOS_PG_TEST_URL keep skipping the live suites so the
 * ordinary PGlite test path remains unchanged. CI steps that explicitly execute a
 * live suite set CATALOGOS_REQUIRE_POSTGRES=1, which turns a missing or blank URL
 * into a collection-time failure instead of a silent skip.
 */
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
