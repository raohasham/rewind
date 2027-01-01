# Rewind

Rewind records an Express request, its PostgreSQL queries, and outbound fetch calls. Select a failing request in the React console, inspect the timeline, then run another build against the recorded dependencies. The comparison shows changes to the HTTP status, captured headers, and JSON fields.

![Rewind showing a failed checkout and the upstream card decline](docs/console.png)

[Single-host deployment](docs/operations.md#single-host-deployment) · [Capture policy](docs/operations.md#capture-policy) · [Load test results](docs/performance.md) · [Replay isolation](docs/operations.md#isolation-modes)

## Try a checkout failure

Use Node.js 22.18+ or 24 and npm. The demo uses synthetic recordings and two real Express handlers. It needs no database, API keys, or third-party services.

```sh
git clone https://github.com/raohasham/rewind.git
cd rewind
npm ci
npm run build
npm run demo
```

Open [localhost:3000](http://localhost:3000). The first checkout returned 500. Select the last span to inspect the payment provider's 402. Click **Replay** to run v1.8.3. The new build returns 402 and changes two JSON fields. Use the arrow beside Replay to run v1.8.2 and verify that it reproduces the recorded response. Stop the demo before running the console on the same port.

## Record an API

Use a separate PostgreSQL database for Rewind. For local development, the included Compose service binds to loopback on port 55432. Run these commands in the same shell.

```sh
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export REWIND_DATABASE_URL="postgres://rewind:$POSTGRES_PASSWORD@127.0.0.1:55432/rewind"
export REWIND_TOKEN="$(openssl rand -hex 32)"
docker compose up -d --wait
npm run migrate
npm pack
```

Keep the generated database password for subsequent starts of that volume. Store the console token in a password manager. Install the tarball from your API project. The package is ESM and uses your application's copy of `pg`.

```sh
npm install /path/to/rewind/rewind-api-express-0.2.0.tgz express@5 pg@8
```

Pass `REWIND_DATABASE_URL` to the API process. Mount the recorder after the JSON parser and before application routes. Keep `listen()` in a separate entry point so replay can import your app.

```ts
import express from 'express';
import { rewind } from '@rewind-api/express';

const app = express();
app.use(express.json({ limit: '32kb' }));

export const recorder = rewind({
  service: 'orders',
  version: 'v1.2.0',
  captureQueries: true,
  captureExternalCalls: true,
  fields: ['sku', 'quantity', 'available', 'state'],
  shouldCapture: (req) => req.path === '/v1/stock',
  onDrop: (reason) => console.warn('Rewind dropped a recording', reason),
});
app.use(recorder);
app.post('/v1/stock', (req, res) => {
  res.json({ sku: req.body.sku, available: req.body.quantity <= 5 });
});

export default app;
```

Back in the Rewind checkout, point the console at a trusted compiled module. Add more entries for other builds. The first matching entry is the default. Omit `REWIND_TARGETS` for inspection only.

```sh
export REWIND_TARGETS='[{"service":"orders","version":"candidate","module":"/absolute/path/to/orders/dist/app.js"}]'
npm start
```

Sign in with `REWIND_TOKEN`. Send a request to your API, then select it in the console. For read-only access, configure a separate `REWIND_VIEWER_TOKEN` before starting the console. The console polls every six seconds while visible. Selecting a row pauses updates. Use the link icon to share the selected recording with another authorized user. Press `/` to search by path, trace ID, or recording ID. On shutdown, stop accepting requests and wait for the HTTP server to drain before `await recorder.close()`.

## Replay offline

Use **Download sanitized recording** in the console, or copy the ID from the **Request** tab and use the CLI on a trusted host with database read access. Treat exports as sensitive and keep them out of version control.

```sh
umask 077
node dist/src/cli.js export "$RECORDING_ID" > case.rewind.json
```

On your development machine, select a trusted target and compare the exported recording. This command requires no database URL.

```sh
export REWIND_TARGETS='[{"service":"orders","version":"candidate","module":"/absolute/path/to/orders/dist/app.js"}]'
node dist/src/cli.js replay case.rewind.json candidate
```

The installed tarball also provides `rewind` as a CLI, for example `npx rewind replay case.rewind.json candidate` in a project with the package installed.

## Scope and safeguards

- **Capture** covers Express 5 JSON handlers, promise-based `pg.Pool.query` and `pg.Client.query`, and the Node global `fetch`. Enable each dependency hook explicitly. The hooks install once per process and use `AsyncLocalStorage` to associate concurrent calls with their requests. Use a single copy of Rewind and pg in the process.
- **Data** defaults to masked JSON fields and query string values. The `fields` allowlist applies across requests, database rows, external calls, and responses. Sensitive names override it. Rewind discards SQL bind values and most headers. Review paths, field names, service names, hosts and allowed values before capturing production traffic.
- **Tracing** uses the application's OpenTelemetry provider and context. Without a provider, the console still gets a timeline and a local trace ID. Rewind never configures an exporter.
- **Replay** uses ordered dependency fixtures. It injects a request into an exported Express app without listening on a port. Mismatched calls fail closed. Redacted values, omitted dependencies, time, randomness, authentication, background jobs and parallel completion order can change the result. See [replay fidelity](docs/operations.md#replay-fidelity).
- **Isolation** uses a fresh, restricted Node process for trusted local builds. Production mode requires a network-disabled Docker image. See [deployment and security](docs/operations.md) before running with real traffic.

## Verify

```sh
npm ci
npm run check
npm test
npx playwright install chromium
npm run e2e
npm audit --omit=dev
```

For the complete integration suite, use a disposable database with permission to create schemas. The test creates and drops its own random schema. The Docker test uses the bundled example target.

```sh
docker build --target runner -t rewind-runner:test .
TEST_DATABASE_URL="$REWIND_DATABASE_URL" TEST_REPLAY_IMAGE=rewind-runner:test npm test
```

To check a fresh installation, restart PostgreSQL during capture and verify the console recovers, run the disposable deployment test. It needs Docker Compose v2. The load test compares the same Express handler with and without capture.

```sh
docker build --target console -t rewind-console:local .
npm run test:deploy
TEST_DATABASE_URL="$REWIND_DATABASE_URL" npm run load
```

The PostgreSQL and Docker tests skip independently when their variables are absent. Set `CHROMIUM_PATH` to use an existing Chromium executable. The browser suite starts its own demo on port 3400.
