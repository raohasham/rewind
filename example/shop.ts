import express from 'express';
import pg from 'pg';

export const cartSql = 'SELECT sku, quantity, amount FROM cart_items WHERE cart_id = $1';
export const userSql = 'SELECT id, tier FROM customers WHERE id = $1';
export const orderSql = 'INSERT INTO orders (id, amount) VALUES ($1, $2) RETURNING id';
export const readSql = 'SELECT id, state FROM resources WHERE path = $1';
export const stockUrl = 'https://inventory.internal/v1/stock';
export const paymentUrl = 'https://api.stripe.com/v1/charges';
export const fields = [
  'cartId',
  'customerId',
  'quantity',
  'tier',
  'sku',
  'id',
  'state',
  'currency',
  'amount',
  'code',
  'error',
  'orderId',
  'available',
  'payment',
  'resource',
];

export function shop(fixed: boolean) {
  const db = new pg.Pool();
  const app = express();
  app.use(express.json());
  app.post('/v1/checkout', async (req, res) => {
    const { customerId, cartId } = req.body;
    await db.query(userSql, [customerId]);
    const {
      rows: [item],
    } = await db.query(cartSql, [cartId]);
    const stock = await fetch(stockUrl);
    if (!(await stock.json()).available) {
      res.status(409).json({ error: 'Out of stock' });
      return;
    }
    const orderId = 'ord_8c2e1';
    await db.query(orderSql, [orderId, item.amount]);
    const payment = await fetch(paymentUrl, {
      method: 'POST',
      body: JSON.stringify({ amount: item.amount, currency: 'usd' }),
    });
    if (!payment.ok) {
      const { code } = await payment.json();
      if (fixed && code === 'card_declined')
        res.status(402).json({ error: 'Card declined', code, orderId });
      else
        res
          .status(500)
          .json({ error: 'Payment authorization failed', code: 'payment_failed', orderId });
      return;
    }
    res.status(201).json({ orderId, state: 'paid' });
  });
  app.use(async (req, res) => {
    const {
      rows: [row],
    } = await db.query(readSql, [req.path]);
    const status =
      row.state === 'missing'
        ? 404
        : row.state === 'invalid'
          ? 422
          : req.method === 'POST'
            ? 201
            : 200;
    res.status(status).json(row);
  });
  return app;
}
