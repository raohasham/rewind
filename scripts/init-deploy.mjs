import { randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

const keys = [
  'ADMIN_PASSWORD',
  'WRITER_PASSWORD',
  'READER_PASSWORD',
  'RETENTION_PASSWORD',
  'REWIND_TOKEN',
  'REWIND_VIEWER_TOKEN',
];
const lines = keys.map((k) => k + '=' + randomBytes(32).toString('hex'));
await writeFile('.env.deploy', lines.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
console.log('Created .env.deploy. Protect these credentials and keep them out of source control.');
