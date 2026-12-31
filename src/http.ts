import type { Snapshot, ResponseSnapshot } from './types.js';
import { MAX_BYTES, headers, parseBody, safeUrl } from './privacy.js';

export function describeCall(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  fields: string[],
) {
  const req = input instanceof Request ? input : undefined;
  const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
  const url = safeUrl(req?.url ?? String(input), fields, true);
  const body = init?.body;
  const data: Snapshot =
    typeof body === 'string'
      ? parseBody(body, 'application/json', fields)
      : body || req?.body
        ? { body: null, omitted: 'unsupported format' }
        : { body: null };
  return { url, method, input: data };
}

export async function readResponse(res: Response, fields: string[]): Promise<ResponseSnapshot> {
  const meta = {
    status: res.status,
    headers: headers({ 'content-type': res.headers.get('content-type') }),
  };
  if (!res.body) return { ...meta, body: null };
  if (!meta.headers['content-type']?.endsWith('json'))
    return { ...meta, body: null, omitted: 'unsupported format' };
  if (Number(res.headers.get('content-length')) > MAX_BYTES)
    return { ...meta, body: null, omitted: 'too large' };
  // Read a bounded clone, without holding up application code or consuming its stream.
  const reader = res.clone().body!.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void reader.cancel().catch(() => {});
  }, 1500);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (timedOut) return { ...meta, body: null, omitted: 'incomplete' };
      if (done)
        return {
          ...meta,
          ...parseBody(Buffer.concat(chunks).toString(), meta.headers['content-type'], fields),
        };
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) return { ...meta, body: null, omitted: 'too large' };
      chunks.push(Buffer.from(value));
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
}
