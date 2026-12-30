import { randomBytes } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import pg from 'pg';

/**
 * Phase 3.43 CI bootstrap for disposable PostgreSQL integration databases.
 *
 * Connects to the loopback CI service container as the bootstrap superuser, verifies
 * PostgreSQL 17, creates a per-run disposable superuser role with a cryptographically
 * random password, recreates one dedicated database per live suite, and writes the
 * masked connection URLs to GITHUB_OUTPUT. No credential is printed to stdout.
 *
 * The test role is a superuser only inside this disposable, loopback-only CI cluster:
 * the migration-upgrade suite force-drops temporary databases and must be able to
 * terminate database connections, including autovacuum backends owned by the bootstrap
 * superuser, so cleanup fails loudly instead of leaking databases.
 */

const databaseNames = {
  url_concurrency: 'catalogos_ci_concurrency',
  url_retry: 'catalogos_ci_retry',
  url_migrations: 'catalogos_ci_migrations',
  url_timeouts: 'catalogos_ci_timeouts',
};
const testRole = 'catalogos_ci';
const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1']);
const secrets = new Set();

function mask(value) {
  if (!value) return;
  secrets.add(value);
  if (process.env.GITHUB_ACTIONS === 'true') {
    process.stdout.write(`::add-mask::${value}\n`);
  }
}

function redact(text) {
  let output = String(text);
  for (const secret of secrets) output = output.split(secret).join('[redacted]');
  return output;
}

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required CI PostgreSQL setting: ${name}`);
  return value;
}

function readBootstrapPassword() {
  const envFile = process.env.CI_POSTGRES_BOOTSTRAP_ENV_FILE?.trim();
  if (envFile) {
    const content = readFileSync(envFile, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      if (!line.startsWith('POSTGRES_PASSWORD=')) continue;
      const value = line.slice('POSTGRES_PASSWORD='.length).trim();
      if (value) {
        mask(value);
        return value;
      }
    }
    throw new Error('Missing POSTGRES_PASSWORD in CI_POSTGRES_BOOTSTRAP_ENV_FILE');
  }
  const direct = requiredEnv('CI_POSTGRES_BOOTSTRAP_PASSWORD');
  mask(direct);
  return direct;
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid CI PostgreSQL port: ${value}`);
  }
  return port;
}

async function waitForAdmin(config) {
  let lastError;
  for (let attempt = 1; attempt <= 30; attempt += 1) {
    const client = new pg.Client({ ...config, connectionTimeoutMillis: 5_000 });
    try {
      await client.connect();
      return { client, attempt };
    } catch (error) {
      await client.end().catch(() => undefined);
      lastError = error;
      if (attempt === 30) break;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  const code = lastError?.code ? ` (${lastError.code})` : '';
  throw new Error(`PostgreSQL CI service did not become reachable${code}: ${redact(lastError?.message ?? 'unknown error')}`);
}

async function verifyVersion(admin) {
  const { rows } = await admin.query(
    `select current_setting('server_version') as version,
            current_setting('server_version_num') as version_num`,
  );
  const row = rows[0];
  const version = String(row?.version ?? '');
  const versionNum = Number(row?.version_num ?? 0);
  if (!/^17\./.test(version) || versionNum < 170000 || versionNum >= 180000) {
    throw new Error(
      `CI requires PostgreSQL 17.x, but connected server reported ${version || 'unknown'} (${versionNum || 'unknown'}).`,
    );
  }
  return { version, versionNum };
}

async function createRoleAndDatabases(admin, password) {
  const exists = await admin.query('select 1 from pg_roles where rolname = $1', [testRole]);
  if (exists.rowCount) {
    await admin.query(
      `alter role ${testRole} with login superuser createdb password '${password}'`,
    );
  } else {
    await admin.query(
      `create role ${testRole} with login superuser createdb password '${password}'`,
    );
  }

  for (const databaseName of Object.values(databaseNames)) {
    if (!/^catalogos_ci_[a-z_]+$/.test(databaseName)) {
      throw new Error(`Unsafe CI database name: ${databaseName}`);
    }
    await admin.query(`drop database if exists "${databaseName}" with (force)`);
    await admin.query(`create database "${databaseName}" owner ${testRole}`);
  }
}

async function verifyTestConnections(host, port, password) {
  for (const [key, databaseName] of Object.entries(databaseNames)) {
    const client = new pg.Client({
      host,
      port,
      user: testRole,
      password,
      database: databaseName,
      connectionTimeoutMillis: 5_000,
      application_name: 'catalogos-ci-verify',
    });
    try {
      await client.connect();
      const { rows } = await client.query(
        'select current_user as user_name, current_database() as database_name',
      );
      if (rows[0]?.user_name !== testRole || rows[0]?.database_name !== databaseName) {
        throw new Error(`Unexpected identity for ${key}: ${JSON.stringify(rows[0])}`);
      }
    } catch (error) {
      throw new Error(
        `Unable to connect to ${databaseName} as ${testRole}: ${redact(error?.message ?? 'unknown error')}`,
      );
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

async function main() {
  const host = process.env.CI_POSTGRES_HOST?.trim() || '127.0.0.1';
  if (!loopbackHosts.has(host)) {
    throw new Error(`Refusing non-loopback CI PostgreSQL host: ${host}`);
  }
  const port = parsePort(process.env.CI_POSTGRES_PORT?.trim() || '5432');
  const user = requiredEnv('CI_POSTGRES_BOOTSTRAP_USER');
  const password = readBootstrapPassword();
  const database = process.env.CI_POSTGRES_BOOTSTRAP_DB?.trim() || 'postgres';

  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) {
    throw new Error('GITHUB_OUTPUT is required to publish masked PostgreSQL test URLs.');
  }

  const { client: admin, attempt } = await waitForAdmin({
    host,
    port,
    user,
    password,
    database,
    application_name: 'catalogos-ci-admin',
  });
  try {
    const identity = await verifyVersion(admin);
    if (attempt > 1) {
      console.log(`PostgreSQL reachable after ${attempt} attempts.`);
    }

    const generatedPassword = randomBytes(32).toString('hex');
    mask(generatedPassword);
    await createRoleAndDatabases(admin, generatedPassword);
    await verifyTestConnections(host, port, generatedPassword);

    const outputLines = [];
    for (const [key, databaseName] of Object.entries(databaseNames)) {
      const url = `postgresql://${testRole}:${generatedPassword}@${host}:${port}/${databaseName}`;
      mask(url);
      outputLines.push(`${key}=${url}`);
    }
    const roleCheck = await admin.query(
      'select rolsuper, rolcreatedb from pg_roles where rolname = $1',
      [testRole],
    );
    if (roleCheck.rows[0]?.rolsuper !== true || roleCheck.rows[0]?.rolcreatedb !== true) {
      throw new Error('Disposable CI test role must be a superuser with CREATEDB.');
    }
    appendFileSync(outputFile, `${outputLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 });
    console.log(
      `PostgreSQL ${identity.version} ready; bootstrapped role ${testRole} and databases ${Object.values(databaseNames).join(', ')}.`,
    );
  } finally {
    await admin.end().catch(() => undefined);
  }
}

main().catch((error) => {
  console.error(`PostgreSQL CI setup failed: ${redact(error?.message ?? error)}`);
  process.exitCode = 1;
});
