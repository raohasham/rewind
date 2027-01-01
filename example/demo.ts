import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createConsole } from '../src/console.js';
import { MemoryStore } from '../src/index.js';
import { sample } from './seed.js';

const store = new MemoryStore();
for (let i = 0; i < 36; i++) await store.put(sample(i));
const token = randomBytes(32).toString('hex');
const app = express();
// Only synthetic data and the two bundled example builds are reachable in this demo.
app.use((req, res, next) => {
  if (req.headers['sec-fetch-site'] === 'cross-site' && req.path.startsWith('/api/')) {
    res.sendStatus(403);
    return;
  }
  req.headers.authorization = 'Bearer ' + token;
  next();
});
app.use(
  createConsole({
    store,
    token,
    targets: [
      { version: 'v1.8.3', module: fileURLToPath(new URL('./candidate.js', import.meta.url)) },
      { version: 'v1.8.2', module: fileURLToPath(new URL('./baseline.js', import.meta.url)) },
    ],
  }),
);
const port = Number(process.env.PORT ?? 3000);
app.listen(port, process.env.HOST ?? '127.0.0.1', () => console.log('Rewind demo on port', port));
