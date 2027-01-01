#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { PostgresStore } from './store.js';
import { createConsole, replay, type Target } from './console.js';

function targets(): Target[] {
  return JSON.parse(process.env.REWIND_TARGETS ?? '[]');
}

const usage = [
  'Rewind · Express recorder and replay console',
  '  rewind migrate                  Initialize the recording database',
  '  rewind serve                    Start the authenticated console',
  '  rewind export <id>              Write a sanitized recording to stdout',
  '  rewind replay <file> <version>  Compare a recording with a configured build',
  '  rewind prune <days>             Delete recordings older than the retention period',
].join('\n');

async function main() {
  const [, , action, arg, version] = process.argv;
  if (!action || ['help', '-h', '--help'].includes(action)) {
    console.log(usage);
    return;
  }
  if (action === 'replay' && arg && version) {
    const target = targets().find((t) => t.version === version);
    if (!target) throw new Error('Unknown version in REWIND_TARGETS');
    const row = JSON.parse(await readFile(arg, 'utf8'));
    const diff = await replay(row, target);
    console.log(JSON.stringify(diff, null, 2));
    return;
  }
  if (action === 'serve') {
    const store = new PostgresStore();
    const app = createConsole({
      store,
      token: process.env.REWIND_TOKEN ?? '',
      viewerToken: process.env.REWIND_VIEWER_TOKEN,
      targets: targets(),
      onAudit: (event) => console.log(JSON.stringify({ time: new Date().toISOString(), ...event })),
    });
    const port = Number(process.env.PORT ?? 3000);
    const host = process.env.HOST ?? '127.0.0.1';
    const server = app.listen(port, host, () =>
      console.log(`Rewind listening at http://${host}:${port}`),
    );
    server.headersTimeout = 10000;
    server.requestTimeout = 15000;
    server.keepAliveTimeout = 5000;
    for (const signal of ['SIGTERM', 'SIGINT']) {
      process.once(signal, () =>
        server.close(() => {
          void store.close();
        }),
      );
    }
    return;
  }
  if (!['migrate', 'prune', 'export'].includes(action)) throw new Error(usage);
  const store = new PostgresStore();
  try {
    if (action === 'migrate') await store.migrate();
    else if (action === 'prune') console.log('Deleted recordings', await store.prune(Number(arg)));
    else {
      if (!arg) throw new Error('Supply a recording ID');
      const record = await store.get(arg);
      if (!record) throw new Error('Recording not found');
      console.log(JSON.stringify(record));
    }
  } finally {
    await store.close();
  }
}
main().catch((error) => {
  console.error('Rewind failed', error instanceof SyntaxError ? 'Invalid JSON' : error.message);
  process.exitCode = 1;
});
