// This entry point runs exactly one trusted build with one recording and exits.
import net from 'node:net';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import pg from 'pg';
import inject from 'light-my-request';
import { capturedBody, headers, parseBody, sqlInfo } from './privacy.js';
import { describeCall } from './http.js';
import type { Recording, ResponseSnapshot } from './types.js';

const write = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;
// Application code must not inherit secrets from the image or host environment.
for (const key of Object.keys(process.env)) delete process.env[key];
process.env.NODE_ENV = 'test';
process.env.TZ = 'UTC';
process.env.REWIND_REPLAY = '1';
let violation = false;
function deny(): never {
  violation = true;
  throw new Error('Replay fixture missing or operation blocked');
}
net.Socket.prototype.connect = deny;
net.Server.prototype.listen = deny;
dgram.createSocket = deny;
syncBuiltinESMExports();

async function run(record: Recording) {
  let index = 0;
  const query = async (...args: unknown[]) => {
    const span = record.spans[index++];
    const info = sqlInfo(args);
    if (
      !span ||
      span.kind !== 'db' ||
      span.omitted ||
      span.statement.includes('[OMITTED]') ||
      span.statement !== info.statement ||
      span.parameters !== info.parameters ||
      args.some((a) => typeof a === 'function')
    )
      deny();
    if (span.error) throw new Error('Recorded query failed');
    return {
      command: span.command,
      rowCount: span.rowCount,
      rows: span.body,
      fields: [],
      oid: null,
    };
  };
  Object.assign(pg.Pool.prototype, { query });
  Object.assign(pg.Client.prototype, { query });
  globalThis.fetch = async (input, init) => {
    const span = record.spans[index++];
    const info = describeCall(input, init, record.fields);
    if (
      !span ||
      span.kind !== 'http' ||
      info.url.includes('[OMITTED]') ||
      span.url !== info.url ||
      span.method !== info.method ||
      span.input.omitted ||
      info.input.omitted ||
      !isDeepStrictEqual(capturedBody(structuredClone(info.input)), capturedBody(span.input)) ||
      span.response.omitted
    )
      deny();
    if (span.error) throw new TypeError('Recorded fetch failed');
    const { headers, status } = span.response;
    return new Response(JSON.stringify(capturedBody(span.response)), { status, headers });
  };
  const { default: app } = await import(pathToFileURL(process.argv[2]!).href);
  const start = performance.now();
  const result = await inject(app, {
    method: record.method,
    url: record.path,
    headers: record.request.headers['content-type']
      ? { 'content-type': record.request.headers['content-type'] }
      : {},
    payload: JSON.stringify(capturedBody(record.request)),
  });
  if (violation) deny();
  const meta = headers(result.headers);
  const response: ResponseSnapshot = {
    status: result.statusCode,
    headers: meta,
    ...parseBody(result.payload, meta['content-type'], record.fields),
  };
  return {
    response,
    duration: Math.round((performance.now() - start) * 100) / 100,
    unused: record.spans.length - index,
  };
}
try {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  const result = await run(JSON.parse(data));
  write(JSON.stringify(result), () => process.exit(0));
} catch {
  process.exit(violation ? 42 : 1);
}
