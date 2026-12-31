import express from 'express';

const app = express().use(express.json({ strict: false }));
app.post('/probe', async (req, res) => {
  const upstream = await fetch(req.query.endpoint, {
    method: 'POST',
    body: JSON.stringify(req.body),
  });
  try {
    res.json({ requestNull: req.body === null, responseNull: (await upstream.json()) === null });
  } catch {
    res.status(502).json({ responseNull: false });
  }
});
export default app;
