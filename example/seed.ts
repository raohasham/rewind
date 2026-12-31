import { randomBytes, randomUUID } from 'node:crypto';
import { MASK, sqlInfo } from '../src/privacy.js';
import type { Dependency, Json, QuerySpan, Recording, ResponseSnapshot } from '../src/types.js';
import { fields, cartSql, userSql, orderSql, readSql, stockUrl, paymentUrl } from './shop.js';

const json = { 'content-type': 'application/json' };
const response = (status: number, body: Json): ResponseSnapshot => ({
  status,
  body,
  headers: json,
});
function db(statement: string, offset: number, duration: number, body: Json[]): QuerySpan {
  return {
    kind: 'db',
    offset,
    duration,
    ...sqlInfo([statement, Array(statement.match(/\$\d/g)?.length ?? 0)]),
    rowCount: body.length,
    body,
  };
}

const examples = [
  ['POST', '/v1/checkout', 500, 842],
  ['GET', '/v1/products', 200, 48],
  ['GET', '/v1/orders/ord_9281', 200, 126],
  ['POST', '/v1/payments', 201, 324],
  ['PATCH', '/v1/customers/cus_42', 200, 87],
  ['GET', '/v1/products/sku_184', 404, 32],
  ['POST', '/v1/orders', 201, 216],
  ['GET', '/v1/customers', 200, 64],
  ['DELETE', '/v1/cart/items/12', 200, 52],
  ['POST', '/v1/checkout', 201, 463],
  ['GET', '/v1/inventory', 200, 96],
  ['POST', '/v1/payments', 422, 172],
  ['GET', '/v1/orders', 200, 63],
  ['PUT', '/v1/cart', 200, 65],
] as const;

export function sample(index = 0, service = 'storefront-api'): Recording {
  const [method, path, status, duration] = examples[index % examples.length]!;
  const checkout = path === '/v1/checkout';
  const failed = status === 500;
  const row = {
    id: 'res_' + (1482 - index),
    state: status === 404 ? 'missing' : status === 422 ? 'invalid' : 'active',
  };
  const scale = duration / 842;
  const spans: Dependency[] = checkout
    ? [
        db(userSql, 24, 60, [{ id: 'cus_42', tier: 'pro' }]),
        db(cartSql, 102, 78, [{ sku: 'sku_128', quantity: 2, amount: 4900 }]),
        {
          kind: 'http',
          method: 'GET',
          url: stockUrl,
          offset: 202,
          duration: 154,
          input: { body: null },
          response: response(200, { available: true }),
        },
        db(orderSql, 378, 95, [{ id: 'ord_8c2e1' }]),
        {
          kind: 'http',
          method: 'POST',
          url: paymentUrl,
          offset: 501,
          duration: 312,
          input: { body: { amount: 4900, currency: 'usd' } },
          response: failed
            ? response(402, { error: 'Your card was declined.', code: 'card_declined' })
            : response(200, { state: 'paid' }),
        },
      ]
    : [db(readSql, 4, duration - 12, [row])];
  if (checkout)
    for (const s of spans) {
      s.offset = Math.round(s.offset * scale);
      s.duration = Math.round(s.duration * scale);
    }
  return {
    id: randomUUID(),
    traceId: randomBytes(16).toString('hex'),
    method,
    path,
    duration,
    status,
    service,
    startedAt: new Date(Date.now() - index * 13700 - 3000).toISOString(),
    version: 'v1.8.2',
    fields,
    incomplete: false,
    request: {
      headers: { ...(method === 'GET' ? {} : json), authorization: MASK },
      body: checkout
        ? { cartId: 'cart_a41f9', customerId: 'cus_42', payment: MASK }
        : method === 'GET'
          ? null
          : { resource: 'storefront' },
    },
    spans,
    response: response(
      status,
      checkout
        ? failed
          ? { error: 'Payment authorization failed', code: 'payment_failed', orderId: 'ord_8c2e1' }
          : { orderId: 'ord_8c2e1', state: 'paid' }
        : row,
    ),
  };
}
