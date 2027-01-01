// Standalone Compose stack only. Never run from the console service or application.
import pg from 'pg';
import { PostgresStore } from './store.js';

async function provision() {
  const store = new PostgresStore();
  try {
    await store.migrate();
  } finally {
    await store.close();
  }
  const db = new pg.Client({ connectionString: process.env.REWIND_DATABASE_URL });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');
    await db.query('REVOKE ALL ON rewind_recordings FROM PUBLIC');
    for (const name of ['writer', 'reader', 'retention']) {
      const role = 'rewind_' + name;
      const password = process.env[name.toUpperCase() + '_PASSWORD'];
      if (!password || !/^[0-9a-f]{64}$/.test(password))
        throw new Error('Invalid generated credential');
      const existing = await db.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [role]);
      const verb = existing.rowCount ? 'ALTER' : 'CREATE';
      await db.query(
        verb +
          ' ROLE ' +
          role +
          ' LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD ' +
          pg.escapeLiteral(password),
      );
      await db.query('GRANT USAGE ON SCHEMA public TO ' + role);
      await db.query('REVOKE ALL ON rewind_recordings FROM ' + role);
    }
    await db.query('GRANT INSERT, SELECT(id) ON rewind_recordings TO rewind_writer');
    await db.query('GRANT SELECT ON rewind_recordings TO rewind_reader');
    await db.query('GRANT SELECT, DELETE ON rewind_recordings TO rewind_retention');
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}
provision().catch(() => {
  console.error(
    'Rewind database provisioning failed. Check server availability and generated credentials.',
  );
  process.exitCode = 1;
});
