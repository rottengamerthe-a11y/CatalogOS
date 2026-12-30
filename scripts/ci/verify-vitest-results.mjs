import { readFileSync } from 'node:fs';

/**
 * Phase 3.43 enforcement for live PostgreSQL Vitest suites.
 *
 * Vitest exits successfully when a suite is unexpectedly skipped. This verifier
 * requires the exact target suite to have passed every expected assertion with zero
 * skipped, pending, todo, or failed tests. It never prints environment values.
 */

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${token}`);
    }
    args[key] = value;
    index += 1;
  }
  return args;
}

function normalizePath(value) {
  return String(value).replace(/\\/g, '/');
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const file = args.file;
  const suite = args.suite;
  const expectedTests = Number(args['expected-tests']);
  if (!file || !suite || !Number.isInteger(expectedTests) || expectedTests < 1) {
    throw new Error(
      'Usage: node scripts/ci/verify-vitest-results.mjs --file <json> --suite <test-file> --expected-tests <n>',
    );
  }

  let report;
  try {
    report = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`Unable to read Vitest JSON result for ${suite}: ${error?.message ?? error}`);
  }

  const expectedSuffix = normalizePath(suite);
  const matches = (report.testResults ?? []).filter((result) => {
    const name = normalizePath(result.name);
    return name === expectedSuffix || name.endsWith(`/${expectedSuffix}`);
  });
  if (matches.length !== 1) {
    throw new Error(
      `Expected exactly one Vitest result for ${suite}, found ${matches.length}. The suite may not have run.`,
    );
  }
  const result = matches[0];
  const assertions = Array.isArray(result.assertionResults) ? result.assertionResults : [];
  const problems = [];

  if (report.success !== true) problems.push(`report.success=${report.success}`);
  if (report.numFailedTests !== 0) problems.push(`failed tests=${report.numFailedTests}`);
  if (report.numFailedTestSuites !== 0) {
    problems.push(`failed suites=${report.numFailedTestSuites}`);
  }
  if (report.numPendingTests !== 0) problems.push(`pending/skipped tests=${report.numPendingTests}`);
  if (report.numTodoTests !== 0) problems.push(`todo tests=${report.numTodoTests}`);
  if (result.status !== 'passed') problems.push(`suite status=${result.status}`);
  if (assertions.length !== expectedTests) {
    problems.push(`expected ${expectedTests} assertions, found ${assertions.length}`);
  }

  const counts = new Map();
  for (const assertion of assertions) {
    const status = assertion.status ?? 'missing';
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  for (const [status, count] of counts) {
    if (status !== 'passed') problems.push(`${count} assertion(s) with status=${status}`);
  }
  const skippedInAssertions = assertions.filter((assertion) => assertion.status !== 'passed');
  if (skippedInAssertions.length > 0) {
    const names = skippedInAssertions
      .slice(0, 5)
      .map((assertion) => `${assertion.fullName ?? '<unnamed>'} [${assertion.status}]`)
      .join('; ');
    problems.push(`non-passed assertions: ${names}`);
  }

  if (problems.length > 0) {
    throw new Error(`Live PostgreSQL suite ${suite} was not fully enforced: ${problems.join('; ')}`);
  }

  const durationMs = Math.max(0, Number(result.endTime ?? 0) - Number(result.startTime ?? 0));
  console.log(
    `[CI] Verified ${suite}: ${assertions.length}/${expectedTests} passed, 0 skipped, 0 failed (${durationMs} ms).`,
  );
}

try {
  main();
} catch (error) {
  console.error(`::error::${error?.message ?? error}`);
  process.exitCode = 1;
}
