import { AsyncLocalStorage } from 'node:async_hooks';
import { context, trace, SpanKind, SpanStatusCode, type Context } from '@opentelemetry/api';
import pg from 'pg';
import { snapshot, sqlInfo } from './privacy.js';
import { describeCall, readResponse } from './http.js';
import type { Recording, Dependency, QuerySpan, HttpSpan } from './types.js';

export interface Scope {
  record: Recording;
  start: number;
  open: boolean;
  parent: Context;
  db: boolean;
  http: boolean;
  pending: Set<Promise<void>>;
}
export const active = new AsyncLocalStorage<Scope>();
export const tracer = trace.getTracer('rewind.express');
export const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100;

function begin(scope: Scope, span: Dependency) {
  scope.record.spans.push(span);
  const start = performance.now();
  const otel = tracer.startSpan(
    span.kind === 'db' ? 'postgresql ' + span.command : 'HTTP ' + span.method,
    {
      kind: SpanKind.CLIENT,
      attributes:
        span.kind === 'db'
          ? { 'db.system.name': 'postgresql', 'db.operation.name': span.command }
          : { 'http.request.method': span.method },
    },
    scope.parent,
  );
  return {
    parent: trace.setSpan(scope.parent, otel),
    end(error?: Dependency['error']) {
      span.duration = elapsed(start);
      if (error) span.error = error;
      if (span.kind === 'http' && span.response.status)
        otel.setAttribute('http.response.status_code', span.response.status);
      if (error || (span.kind === 'http' && span.response.status >= 400))
        otel.setStatus({ code: SpanStatusCode.ERROR });
      otel.end();
    },
  };
}
function current(kind: 'http' | 'db') {
  const scope = active.getStore();
  if (!scope?.open || !scope[kind]) return;
  if (scope.record.spans.length >= 32) {
    scope.record.incomplete = true;
    return;
  }
  return scope;
}

type QueryMethod = (...args: unknown[]) => unknown;
function wrapQuery(target: { query: QueryMethod }) {
  const original = target.query;
  target.query = function (...args) {
    const config = args[0] as { submit?: unknown; callback?: unknown } | undefined;
    // Pool.query delegates via a callback to Client.query. Only capture Promise calls.
    if (
      !active.getStore()?.db ||
      args.some((x) => typeof x === 'function') ||
      config?.submit ||
      config?.callback
    )
      return original.apply(this, args);
    const scope = current('db');
    if (!scope) return original.apply(this, args);
    let info;
    try {
      info = sqlInfo(args);
    } catch {
      scope.record.incomplete = true;
      return original.apply(this, args);
    }
    const span: QuerySpan = {
      kind: 'db',
      ...info,
      offset: elapsed(scope.start),
      duration: -1,
      body: null,
      rowCount: null,
    };
    const op = begin(scope, span);
    try {
      const result = context.with(op.parent, () =>
        original.apply(this, args),
      ) as Promise<pg.QueryResult>;
      return result.then(
        (value) => {
          try {
            if (!Array.isArray(value.rows)) span.omitted = 'unsupported format';
            else {
              span.rowCount = value.rowCount;
              Object.assign(span, snapshot(value.rows, scope.record.fields));
            }
          } catch {
            span.omitted = 'incomplete';
          }
          op.end();
          return value;
        },
        (error) => {
          op.end('query failed');
          throw error;
        },
      );
    } catch (error) {
      op.end('query failed');
      throw error;
    }
  };
}
function wrapFetch() {
  const original = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    const scope = current('http');
    if (!scope) return original(input, init);
    let info;
    try {
      info = describeCall(input, init, scope.record.fields);
    } catch {
      scope.record.incomplete = true;
      return original(input, init);
    }
    const span: HttpSpan = {
      kind: 'http',
      ...info,
      offset: elapsed(scope.start),
      duration: -1,
      response: { status: 0, headers: {}, body: null },
    };
    const op = begin(scope, span);
    let result: Response;
    try {
      result = await context.with(op.parent, () => original(input, init));
    } catch (error) {
      op.end('fetch failed');
      throw error;
    }
    span.response.status = result.status;
    op.end();
    const task = readResponse(result, scope.record.fields).then(
      (response) => {
        span.response = response;
      },
      () => {
        span.response.omitted = 'incomplete';
      },
    );
    scope.pending.add(task);
    void task.finally(() => scope.pending.delete(task));
    return result;
  };
}
let pgInstalled = false,
  fetchInstalled = false;
export function install(db: boolean, http: boolean) {
  if (db && !pgInstalled) {
    for (const driver of [pg.Pool, pg.Client])
      wrapQuery(driver.prototype as unknown as { query: QueryMethod });
    pgInstalled = true;
  }
  if (http && !fetchInstalled) {
    wrapFetch();
    fetchInstalled = true;
  }
}
