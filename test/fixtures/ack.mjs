import express from 'express';

const app = express();
app.post('/submit', async (req, res) => {
  const ack = await fetch(req.query.endpoint, { method: 'POST' });
  res.json({ status: ack.status, empty: (await ack.text()) === '' });
});
export default app;
