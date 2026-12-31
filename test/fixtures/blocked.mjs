import express from 'express';
import { connect } from 'node:net';
const app = express();
app.use(async (_req, res) => {
  try {
    connect(5432, '127.0.0.1');
  } catch {}
  try {
    await fetch('https://unrecorded.invalid/');
  } catch {}
  res.json({ ok: true });
});
export default app;
