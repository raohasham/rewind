import { timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { replay, ReplayError, type Target } from './replay.js';
import type { Filter, Store } from './types.js';

export { compare, replay, type Target } from './replay.js';

interface ConsoleOptions {
  store: Store;
  token: string;
  targets?: Target[];
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
class InvalidFilter extends Error {}
function filters(query: express.Request['query']): Filter {
  const read = (name: string) => {
    const raw = query[name];
    if (raw === undefined) return;
    if (typeof raw !== 'string' || raw.length > 200 || raw.includes('\0'))
      throw new InvalidFilter();
    return raw || undefined;
  };
  const search = read('search'),
    service = read('service'),
    method = read('method'),
    status = Number(read('status') ?? 0);
  const minutes = Number(read('minutes') ?? 0);
  if (![0, 1, 2, 3, 4, 5].includes(status) || ![0, 15, 60, 360, 1440, 10080].includes(minutes))
    throw new InvalidFilter();
  const after = read('after');
  let cursor;
  if (after) {
    const [startedAt, id] = after.split('|');
    if (!startedAt || !id || !uuid.test(id) || !Number.isFinite(Date.parse(startedAt)))
      throw new InvalidFilter();
    cursor = { startedAt: new Date(startedAt).toISOString(), id };
  }
  return {
    service,
    method,
    status,
    search,
    cursor,
    limit: 51,
    since: minutes ? new Date(Date.now() - minutes * 60000).toISOString() : undefined,
  };
}
export function createConsole({ store, token, targets = [] }: ConsoleOptions) {
  if (!token || token.length < 32) throw new Error('REWIND_TOKEN must be at least 32 characters');
  if (
    !Array.isArray(targets) ||
    new Set(targets.map((t) => t.version)).size !== targets.length ||
    targets.some(
      (t) =>
        !t.module ||
        typeof t.module !== 'string' ||
        typeof t.version !== 'string' ||
        !t.version ||
        (t.image && !/^[a-z0-9][\w./:@-]*$/i.test(t.image)),
    )
  )
    throw new Error('Invalid replay targets');
  const app = express();
  app.disable('x-powered-by');
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          'upgrade-insecure-requests': null,
          'connect-src': ["'self'"],
          'font-src': ["'self'"],
          'style-src': ["'self'", "'unsafe-inline'"],
          'frame-ancestors': ["'none'"],
        },
      },
      strictTransportSecurity: process.env.NODE_ENV === 'production',
    }),
  );
  const api = express.Router();
  app.use('/api', api);
  api.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(rateLimit({ limit: 240, windowMs: 60000, standardHeaders: true, legacyHeaders: false }));
  const secret = Buffer.from('Bearer ' + token);
  api.use((req, res, next) => {
    const received = Buffer.from(req.headers.authorization ?? '');
    if (received.length !== secret.length || !timingSafeEqual(received, secret)) {
      res.status(401).json({ error: 'Enter a valid access token.' });
      return;
    }
    next();
  });
  api.get('/config', async (_req, res) => {
    res.json({
      services: await store.services(),
      targets: targets.map(({ version, service }) => ({ version, service })),
    });
  });
  api.get('/requests', async (req, res) => {
    const rows = await store.list(filters(req.query));
    res.json({ rows: rows.slice(0, 50), more: rows.length > 50 });
  });
  api.get('/requests/:id', async (req, res) => {
    const record = uuid.test(req.params.id) ? await store.get(req.params.id) : undefined;
    if (!record) {
      res.status(404).json({ error: 'Recording not found.' });
      return;
    }
    res.json(record);
  });
  let running = 0;
  api.post(
    '/requests/:id/replay',
    rateLimit({ limit: 20, windowMs: 60000 }),
    express.json({ limit: '1kb' }),
    async (req, res) => {
      const target = targets.find((t) => t.version === req.body?.version);
      if (!target) {
        res.status(400).json({ error: 'Unknown replay target.' });
        return;
      }
      const id = req.params.id;
      const record = typeof id === 'string' && uuid.test(id) ? await store.get(id) : undefined;
      if (!record) {
        res.status(404).json({ error: 'Recording not found.' });
        return;
      }
      if (running >= 2) {
        res.status(429).json({ error: 'All replay workers are busy.' });
        return;
      }
      running++;
      try {
        res.json(await replay(record, target));
      } finally {
        running--;
      }
    },
  );
  app.use(
    express.static(fileURLToPath(new URL('../web', import.meta.url)), { index: 'index.html' }),
  );
  const errors: express.ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof ReplayError) res.status(422).json({ error: err.message });
    else if (err instanceof InvalidFilter || err.status === 400 || err.status === 413)
      res.status(400).json({ error: 'Invalid request.' });
    else res.status(503).json({ error: 'Recording service unavailable.' });
  };
  app.use(errors);
  return app;
}
