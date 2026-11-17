import { rm } from 'node:fs/promises';
import { env } from '../env.js';
import { getDb, migrate } from '../db/index.js';

if (env.databaseUrl) {
  console.error(
    'DATABASE_URL is set. Refusing to drop a remote database. Unset DATABASE_URL or drop the schema manually.',
  );
  process.exit(1);
}

await rm(env.dataDir, { recursive: true, force: true });
const db = await getDb();
await migrate(db, (m) => console.log(m));
console.log(`Local database reset in ${env.dataDir}`);
await db.close();
