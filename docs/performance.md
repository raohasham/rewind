# Measuring capture overhead

Choose a route allowlist and start with a low sample rate. Watch p95 latency, RSS, storage growth and dropped recordings for each service. Increasing the queue absorbs a short burst at the cost of memory and shutdown time. If incoming writes consistently exceed database capacity, reduce the sample rate or scale the recording database.

## Reproduce

Run from the checkout after `npm ci`. Set `TEST_DATABASE_URL` to a disposable PostgreSQL database with permission to create schemas. Each run creates and drops its own schema. Ensure both processes can open enough sockets for the selected concurrency.

```sh
REQUESTS=10000 CONCURRENCY=50 MAX_PENDING=1024 REQUIRE_ALL=1 npm run load
CONCURRENCY=2000 MAX_PENDING=1024 SAMPLE_RATE=0.1 REQUIRE_ALL=1 npm run load
CONCURRENCY=2000 MAX_PENDING=1024 SAMPLE_RATE=1 npm run load
```

The HTTP client and Express server run in separate processes on the same host. The client warms up with at least 500 requests, then sends 10,000 small JSON POSTs over keep-alive connections by default. The handler waits 5 ms and returns JSON. The test enables pg and fetch instrumentation during capture. This synthetic route itself makes no dependency calls. See `test/stock.test.ts` for a separate concurrent reservation test with PostgreSQL writes, outbound HTTP and replay.

The script verifies every HTTP response, compares database row counts against successful writes including warm-up, and checks that a test secret never reached stored recordings. Storage and capture errors fail the test. Use `REQUIRE_ALL=1` to fail on any capacity drop too. Intentionally unsampled requests do not count as drops. The reported throughput and HTTP latency exclude the final drain. Peak RSS includes warm-up and covers only the server process.

## Observed results

Single runs on a shared Linux host with a four-CPU quota, Node 24.22.3 and local PostgreSQL 17 in Docker. Each row includes its own baseline with recording disabled. All 10,000 measured application responses in each run were correct.

| Clients | Sample | maxPending | Stored | Capacity drops | p95 ms, baseline → capture | Peak MiB, baseline → capture | Requests/s, baseline → capture |
| ------: | -----: | ---------: | -----: | -------------: | -------------------------: | ---------------------------: | -----------------------------: |
|      50 |    10% |        256 |    998 |              0 |              30.83 → 30.85 |                81.23 → 96.00 |                  4,394 → 2,984 |
|      50 |   100% |      1,024 | 10,000 |              0 |              33.13 → 58.77 |               72.87 → 150.74 |                  3,462 → 1,719 |
|   2,000 |    10% |      1,024 |  1,041 |              0 |          1,085.56 → 655.35 |              153.48 → 169.50 |                  3,257 → 4,594 |
|   2,000 |   100% |      1,024 |  2,048 |          7,952 |          1,007.77 → 931.27 |              156.10 → 245.84 |                  3,155 → 3,235 |
|   2,000 |   100% |     12,000 | 10,000 |              0 |          795.67 → 1,876.42 |              152.29 → 327.86 |                  3,459 → 1,570 |

The 12,000 setting was a burst experiment with small bodies. Draining took another 1.77 seconds. The SDK defaults to 64 pending captures per recorder. Large, slow requests and many spans can use much more memory. Each PostgreSQL store also enforces independent row and byte budgets. Avoid copying stress-test limits into a live service.

Scheduling and database load vary substantially on a shared machine. Faster instrumented runs at saturation are inconclusive. Repeat the test with realistic payloads, dependency timing, sustained traffic, database distance and retention volume before choosing a capacity target.
