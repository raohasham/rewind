import { randomBytes, randomUUID } from 'node:crypto';
import { context, isSpanContextValid, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { RequestHandler, Request, Response } from 'express';
import { PostgresStore } from './store.js';
import { headers, MAX_BYTES, parseBody, safeUrl, snapshot } from './privacy.js';
import { active, elapsed, install, tracer, type Scope } from './instrument.js';
import type { Recording, Store } from './types.js';

export { MemoryStore, PostgresStore } from './store.js';
export type * from './types.js';
export interface Options {
  store?: Store;
  service?: string;
  version?: string;
  captureQueries?: boolean;
  captureExternalCalls?: boolean;
  fields?: string[];
  sampleRate?: number;
  maxPending?: number;
  shouldCapture?: (request: Request) => boolean;
  onDrop?: (reason: 'capacity' | 'capture' | 'storage') => void;
}
export interface Recorder extends RequestHandler {
  stats(): { pending: number; written: number; dropped: number };
  flush(): Promise<void>;
  close(): Promise<void>;
}

function tap(res: Response) {
  let size = 0;
  const chunks: Buffer[] = [];
  for (const method of ['write', 'end'] as const) {
    const original = res[method] as (...args: unknown[]) => unknown;
    res[method] = function (this: Response, ...args: unknown[]) {
      const [value, encoding] = args;
      if (
        size <= MAX_BYTES &&
        (typeof value === 'string' || value instanceof Uint8Array) &&
        value.length > 0
      ) {
        try {
          size +=
            typeof value === 'string'
              ? Buffer.byteLength(
                  value,
                  typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined,
                )
              : value.byteLength;
          if (size <= MAX_BYTES)
            chunks.push(
              typeof value === 'string'
                ? Buffer.from(
                    value,
                    typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined,
                  )
                : Buffer.from(value),
            );
        } catch {
          size = MAX_BYTES + 1;
        }
      }
      return original.apply(this, args);
    } as typeof res.write & typeof res.end;
  }
  return (type: string | undefined, fields: string[]) =>
    size > MAX_BYTES
      ? { body: null, omitted: 'too large' as const }
      : parseBody(Buffer.concat(chunks).toString(), type, fields);
}

export function rewind(options: Options = {}): Recorder {
  const {
    captureQueries: db = false,
    captureExternalCalls: http = false,
    service = 'api',
    version = 'local',
    sampleRate = 1,
    maxPending = 64,
  } = options;
  const fields = [...new Set(options.fields ?? [])];
  if (
    !Number.isFinite(sampleRate) ||
    sampleRate < 0 ||
    sampleRate > 1 ||
    !Number.isSafeInteger(maxPending) ||
    maxPending < 1
  )
    throw new RangeError('Invalid capture limits');
  if (
    ![service, version].every((v) => /^[\w.@/-]{1,96}$/.test(v)) ||
    fields.length > 256 ||
    fields.some((key) => key.length > 128)
  )
    throw new Error('Invalid service, version or fields');
  const replay = process.env.REWIND_REPLAY === '1';
  const owned = options.store || replay ? undefined : new PostgresStore();
  const store = options.store ?? owned;
  if (!replay) install(db, http);
  let pending = 0,
    written = 0,
    dropped = 0,
    closed = false;
  const queue = new Set<Promise<void>>();
  function drop(reason: Parameters<NonNullable<Options['onDrop']>>[0]) {
    dropped++;
    try {
      options.onDrop?.(reason);
    } catch {
      /* Never propagate monitoring errors into a request. */
    }
  }
  function startCapture(req: Request, res: Response) {
    if (!store || closed || replay || Math.random() >= sampleRate) return false;
    if (pending >= maxPending) {
      drop('capacity');
      return false;
    }

    try {
      if (options.shouldCapture && !options.shouldCapture(req)) return false;
      const start = performance.now();
      const span = tracer.startSpan('rewind ' + req.method, {
        kind: SpanKind.INTERNAL,
        attributes: {
          'http.request.method': req.method,
          'rewind.service': service,
          'rewind.version': version,
        },
      });
      const parent = trace.setSpan(context.active(), span);
      const record: Recording = {
        id: randomUUID(),
        traceId: isSpanContextValid(span.spanContext())
          ? span.spanContext().traceId
          : randomBytes(16).toString('hex'),
        startedAt: new Date().toISOString(),
        service,
        version,
        method: req.method,
        path: safeUrl(req.originalUrl, fields),
        duration: 0,
        status: 0,
        fields,
        incomplete: false,
        spans: [],
        request: {
          headers: headers(req.headers),
          ...(req.body === undefined &&
          (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)
            ? { body: null, omitted: 'unsupported format' as const }
            : snapshot(req.body, fields)),
        },
        response: { status: 0, headers: {}, body: null },
      };
      const read = tap(res);
      const scope: Scope = { start, record, db, http, open: true, pending: new Set(), parent };
      pending++;
      function finish() {
        if (!scope.open) return;
        scope.open = false;
        record.duration = elapsed(start);
        record.status = res.writableFinished ? res.statusCode : 499;
        record.incomplete ||= !res.writableFinished || record.spans.some((s) => s.duration < 0);
        span.setAttribute('http.response.status_code', record.status);
        if (record.status >= 500 || record.incomplete)
          span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
        const task = active
          .exit(async () => {
            await Promise.all(scope.pending);
            const meta = headers(res.getHeaders());
            record.response = {
              status: record.status,
              headers: meta,
              ...read(meta['content-type'], fields),
            };
            for (const dep of record.spans)
              if (dep.duration < 0) {
                dep.duration = Math.max(0, record.duration - dep.offset);
                dep.error = 'incomplete';
              }
            await store!.put(record);
            written++;
          })
          .catch(() => drop('storage'))
          .finally(() => {
            pending--;
            queue.delete(task);
          });
        queue.add(task);
      }
      res.once('finish', finish);
      res.once('close', finish);
      return scope;
    } catch {
      drop('capture');
      return false;
    }
  }
  const middleware: RequestHandler = (req, res, next) => {
    const scope = startCapture(req, res);
    if (!scope) return next();
    active.run(scope, () => context.with(scope.parent, next));
  };
  async function flush() {
    await Promise.all([...queue]);
  }
  return Object.assign(middleware, {
    stats: () => ({ pending, written, dropped }),
    flush,
    async close() {
      closed = true;
      await flush();
      await owned?.close();
    },
  });
}
