import express from 'express';
import pg from 'pg';

// The live server and replay worker execute exactly the same reservation handler.
export function inventory(db) {
  const app = express();
  app.post('/reserve', async (req, res) => {
    const { sku, quantity, requestId } = req.body;
    const {
      rows: [item],
    } = await db.query(
      'UPDATE stock SET available = available - $2 WHERE sku = $1 AND available >= $2 RETURNING available, endpoint, secret',
      [sku, quantity],
    );
    if (!item) {
      res.status(409).json({ requestId, state: 'sold-out' });
      return;
    }
    await db.query('INSERT INTO reservations (id,sku) VALUES ($1,$2)', [requestId, sku]);
    const response = await fetch(item.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + item.secret },
      body: JSON.stringify({ sku, requestId, quantity }),
    });
    res.status(response.status === 202 ? 201 : 502).json({ requestId, remaining: item.available });
  });
  return app;
}

export default express().use(express.json()).use(inventory(new pg.Pool()));
