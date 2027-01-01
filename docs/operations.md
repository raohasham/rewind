# Operating Rewind

## Boundaries

Rewind is a self-hosted, single-trust-domain debugger. Both tokens can view and download every recording. Only the operator token (`REWIND_TOKEN`) can list and invoke configured replay targets. Set a different `REWIND_VIEWER_TOKEN` to allow read-only access. Both secrets must contain at least 32 characters. Separate environments and tenants into independent databases and consoles. Keep the console private. Use a TLS reverse proxy, organizational authentication and access logs that exclude request bodies, authorization headers and query strings. The console stores its bearer token in the browser tab's session storage. Sign out on shared machines.

The Express process only needs a recording database URL. Give the console a different, read-only database role. Keep database credentials out of replay builds. Use encrypted connections to remote PostgreSQL with a verified CA, encrypted volumes and equivalent safeguards for backups. Run migrations once under a schema owner. Use the following permissions for pre-created roles.

```sql
GRANT USAGE ON SCHEMA public TO rewind_writer, rewind_reader, rewind_retention;
GRANT INSERT ON rewind_recordings TO rewind_writer;
GRANT SELECT (id) ON rewind_recordings TO rewind_writer;
GRANT SELECT ON rewind_recordings TO rewind_reader;
GRANT SELECT, DELETE ON rewind_recordings TO rewind_retention;
```

Configure a trusted search path and restrict schema creation. Keep recording tables separate from application tables. The startup migration is idempotent. The current schema stores a small indexed summary and a JSONB recording per request. List results use descending time and UUID cursors. Full recording IDs use the primary key. Other searches use case-insensitive substring matching, so narrow the time and service on large datasets.

## Single-host deployment

This Compose stack serves the inspection console on `127.0.0.1:3300` and PostgreSQL 17 on `127.0.0.1:55433`. An initialization job creates a dedicated schema table and separate writer, reader and retention logins. The non-root console has a read-only filesystem and only the reader login. Use the downloaded recording on a separate [replay host](#isolation-modes).

From a fresh checkout, use a clean shell with Node 22.18+ or 24 and Docker Compose v2. Exported shell variables override Compose file values. Keep this environment separate from the demo and development setup.

```sh
node scripts/init-deploy.mjs
docker build --target console -t rewind-console:local .
docker compose --env-file .env.deploy -f compose.deploy.yaml up -d --wait --no-build
curl -fsS http://127.0.0.1:3300/health/ready
```

The generator creates `.env.deploy` once with mode 0600. Store it securely, back it up separately and keep it out of source control. A new file will not reset an existing database administrator password. Docker administrators can read container environments. Use a managed secret store for a shared environment. Avoid printing resolved Compose configuration in logs.

1. Give the host API only its writer connection string via `REWIND_DATABASE_URL`. Replace the placeholder in `postgres://rewind_writer:<WRITER_PASSWORD>@127.0.0.1:55433/rewind` with the generated writer password. Keep the other secrets out of the API environment.
2. Visit the loopback console or put it behind an authenticated TLS proxy. Use the viewer token for ordinary inspection. To rotate console tokens, update the secrets and recreate the console with the same Compose command.
3. Schedule `docker compose --env-file .env.deploy -f compose.deploy.yaml run --rm --no-deps prune` daily. The default retention window is seven days. The prune service runs only on demand.
4. Back up the database and test a restore to a separate instance before relying on the recordings. To upgrade, build the new console image, repeat the startup command and verify readiness and a new capture. To stop, use `docker compose --env-file .env.deploy -f compose.deploy.yaml down`. Keep the named volume. Deleting it erases recordings.

This is a single host with one database. For high availability, use a managed PostgreSQL service with tested backups and failover. Run migrations with its owner credentials and the console with reader credentials.

## Health and audit logs

`GET /health/live` checks the HTTP process. `GET /health/ready` verifies the store can read the recording table and returns 503 when unavailable. These unauthenticated endpoints return only a status and share readiness results for one second. Use liveness for process restarts and readiness for traffic routing.

The CLI logs JSON events for access denials, individual recording reads and replay requests handled by the console. Events include time, action, role, HTTP status and, when available, recording ID and build version. The embedded console accepts an `onAudit` callback. Downloads use data already fetched by the browser. A read event cannot distinguish viewing from saving. Shared tokens identify roles. Keep individual user attribution at your identity gateway.

## Capture policy

| Option                 | Default        | Behavior                                                                                         |
| ---------------------- | -------------- | ------------------------------------------------------------------------------------------------ |
| `store`                | PostgreSQL     | Reads `REWIND_DATABASE_URL`. Inject a Store for another sink. The caller closes injected stores. |
| `service`, `version`   | `api`, `local` | Supply stable service and build identifiers.                                                     |
| `fields`               | `[]`           | Allow exact JSON keys and query parameter names. Include each parent for nested objects.         |
| `shouldCapture`        | All routes     | Synchronous predicate. Prefer a positive route allowlist.                                        |
| `sampleRate`           | `1`            | Fraction from 0 through 1, sampled before the handler runs.                                      |
| `maxPending`           | `64`           | Maximum in-flight captures and writes per recorder. Excess requests continue without capture.    |
| `captureQueries`       | `false`        | Trace promise-based pg queries and bounded, sanitized rows.                                      |
| `captureExternalCalls` | `false`        | Trace global fetch calls and clone bounded JSON responses.                                       |
| `onDrop`               | Unset          | Receives `capacity`, `capture` or `storage`. Use a counter, never the original payload.          |

Raw body data may pass through process memory. Only sanitized snapshots go to the store. The recorder caps each JSON snapshot at 32 KiB, depth at 12, each array at 512 entries and dependency spans at 32. Fetch clone reads time out after 1.5 seconds. The timeline measures fetch through response headers. Non-JSON and oversized responses are omitted. Unknown JSON values become `[REDACTED]`. Authorization and cookie headers become markers. The recorder retains selected MIME types and drops other headers. URL credentials and fragments are discarded. Rewind masks common sensitive fields, email-like strings and some secret patterns.

Paths, hostnames, SQL identifiers and JSON key names can still identify users. Never put secrets in these locations. Treat allowed free text as potentially sensitive. Exclude password resets, sign-in flows, payment details, file uploads, streaming routes and sensitive workloads until individually reviewed. Use parameterized SQL. Literal SQL, comments, quoted identifiers and unsupported syntax can replace the statement with an omission marker. Do not rely on redaction as proof of compliance.

The recorder emits an internal request span and client spans using `@opentelemetry/api`. Initialize your existing SDK before loading the app. Rewind's span attributes exclude bodies, URLs and SQL. Independently configured HTTP or pg auto-instrumentation may capture more data or create duplicate client spans. Review those settings separately.

## Production rollout

1. Start in staging. Compare a sample of persisted JSON against your privacy policy and check real baseline replays. Test that a database outage leaves the API serving requests.
2. Set a low sample rate and measure handler latency, memory, write throughput and storage growth under representative traffic. Check `recorder.stats()` for pending, written and dropped totals. Writes are asynchronous and best effort. Process termination can lose queued captures. The PostgreSQL store groups writes for 4 ms and uses four queues. Each holds at most 4,096 rows and 8 MiB of serialized values, including active writes. Batches target 32 rows or 1 MiB. A larger single recording is sent alone. Each queue retries transient database failures twice with jitter, then rejects work for 1.5 seconds. Repeated IDs preserve the first successful write. A prolonged outage drops captures. Alert on `onDrop` counts by reason and check [measured capacity](performance.md).
3. Set a retention policy. Run `node dist/src/cli.js prune 7` daily with the retention role for a seven-day window. It removes older rows in batches of 1,000. Schedule backup expiry and delete offline exports separately.
4. Rotate both console tokens by replacing their secrets and restarting the console. Use at least 32 random characters. The API rate limit is 240 requests per minute per peer IP and 20 replays per minute. At most two replay workers run per console. Behind a proxy, callers may share a limit. Use additional identity-based limits at the gateway.
5. Stop HTTP ingress and drain requests before calling `recorder.close()`. The recorder flushes completed requests and ends its owned connection pool. `recorder.flush()` waits for writes queued at invocation.

The default CLI binds to `127.0.0.1:3000`. Set `HOST` and `PORT` deliberately. Build a non-root console image with `docker build --target console -t rewind-console .` and pass database and token settings from your secret manager. Use this image for inspection. It has no Docker client or daemon socket. Run isolated replay from a dedicated trusted runner host. A Docker socket grants broad host control and should stay outside a web-facing container.

## Replay fidelity

A target is a server-configured build with a unique version, module path and optional service constraint. The browser can choose its version only. The default export must be an Express app with no listener, startup connections, schedulers or irreversible initialization. `REWIND_REPLAY=1` is set before the module loads. The worker clears inherited environment variables before loading the application and sets only `NODE_ENV=test`, `TZ=UTC` and `REWIND_REPLAY=1`. The recorder then passes requests through. Supply synthetic authentication in a dedicated replay entry point if your app requires it. Never trust a request header to enable such a mode.

- The worker injects method, sanitized path, JSON content type and sanitized JSON. Original credentials are never forwarded. Authenticated behavior may diverge.
- It matches pg calls by invocation order, normalized SQL text and parameter count. Bind values are excluded. Changing a bind value alone cannot be detected. Only command, row count and JSON-compatible result rows are reproduced. Native type parsers, transaction sessions, streams and callbacks are outside this adapter.
- Fetch matches by invocation order, method, sanitized URL and sanitized JSON string input. It returns the recorded status, captured content type and sanitized JSON. New recordings distinguish JSON `null` from an empty body with an optional `jsonNull: true` marker. Older recordings lack that distinction and replay a null body as empty. Raw streams, multipart requests, Axios, third-party HTTP clients and custom pools require additional adapters.
- An unrecorded dependency, blocked socket or missing required fixture fails the run even when the application catches the exception. Unused trailing dependencies produce a warning. Dependency exceptions are simulated with generic errors. Delays, clock, random values, global caches and concurrent scheduling are not virtualized.
- The diff uses escaped JSON Pointer paths and compares status, captured headers and sanitized JSON. Object key order is ignored. It reports up to 100 changes. An unchanged comparison covers only captured fields. Replaying a write supplies the recorded result, so it cannot validate database constraints or a changed schema.

## Isolation modes

**Local development** uses a fresh Node worker with a minimal environment, Node permissions, a 96 MiB V8 heap limit and an eight-second deadline. Rewind intercepts fetch and pg and blocks standard TCP connection, listener and UDP socket creation. The worker can read files, and JavaScript hooks cannot enforce complete network isolation. Use only your own trusted code and trusted recordings. Keep production credentials off the machine.

**Production** requires an image target when `NODE_ENV=production`. Run the host CLI with Docker installed and a locally built, reviewed image. The runner uses `--network=none`, a read-only root filesystem, no host mounts, dropped capabilities, no privilege escalation, UID 1000, 192 MiB of memory, one CPU, a 32-process cap and a 30-second deadline. It never pulls the target during replay.

```sh
docker build --target runner -t rewind-runner:example .
export REWIND_TARGETS='[{"service":"storefront-api","version":"v1.8.3","image":"rewind-runner:example","module":"dist/example/candidate.js"}]'
NODE_ENV=production node dist/src/cli.js replay case.rewind.json v1.8.3
```

The example expects a matching storefront recording. For your service, extend the Dockerfile's runner stage with your compiled module and its production dependencies, or build an equivalent image. The working directory must contain `dist/src/worker.js`, the configured module and one shared copy of pg. Include Node 24 and GNU `/usr/bin/timeout`. Verify the build with a known recording before enabling it. Keep secrets and dotenv files out of all image layers. Use a pinned, immutable build reference in deployed configuration.
