import express from 'express';
import pg from 'pg';
import { rewind } from '../../dist/src/index.js';
const app = express()
  .use(express.json())
  .use(rewind({ captureQueries: true, captureExternalCalls: true }));
const db = new pg.Pool();
app.post('/charge', async (req, res) => {
  const { sku, endpoint } = req.body;
  const { rows } = await db.query(
    'INSERT INTO ledger(sku,secret) VALUES ($1,$2) RETURNING sku,secret',
    [sku, 'unused'],
  );
  const result = await fetch(endpoint + '/pay', {
    method: 'POST',
    body: JSON.stringify({ sku: rows[0].sku }),
  });
  res.status(201).json(await result.json());
});
export default app;
