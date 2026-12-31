import type { Express } from 'express';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';

export async function listen(t: TestContext, app: Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  );
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
}
