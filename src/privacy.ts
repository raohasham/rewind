import type { HeadersMap, Json, Snapshot } from './types.js';

export const MASK = '[REDACTED]';
export const MAX_BYTES = 32 * 1024;
const sensitive =
  /pass(word|wd|phrase)?|secret|token|cookie|authorization|apikey|credential|privatekey|signingkey|accesskey|clientkey|recoverycode|session|signature|bearer|creditcard|cardnumber|securitycode|routingnumber|bankaccount|cvv|cvc|ssn|email|phone|address|dob|pin$|otp$|^key$|^auth$|^codeverifier$/i;

function restricted(key: string) {
  return sensitive.test(key.normalize('NFKC').replace(/[^a-z0-9]/gi, ''));
}
export function allowed(key: string, fields: string[]) {
  return fields.includes(key) && !restricted(key);
}
function visible(value: string) {
  // An allowed field can still contain a signed URL, a forwarded credential or a key.
  if (
    /(?:token|password|api[-_]?key|secret|signature|session|authorization|cookie|x-amz-credential)["']?\s*(?:[=:]|%3d)|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|ASIA)[\w-]{8,}/i.test(
      value,
    )
  )
    return MASK;
  return /@|\b(?:bearer|basic)\s+\S+|\beyJ[\w-]+\.[\w-]+\.|\b(?:sk[-_]|ghp_|AKIA)[a-z\d_-]{10,}|(?:\d[ -]?){13,19}/i.test(
    value,
  )
    ? MASK
    : value;
}
// Limit traversal before serialization. Never retain a prefix of a malformed or oversized body.
export function snapshot(input: unknown, fields: string[]): Snapshot {
  if (input === null) return { body: null, jsonNull: true };
  let remaining = MAX_BYTES;
  function visit(value: unknown, depth: number, enabled: boolean): Json {
    if (depth > 12 || --remaining < 0) throw new RangeError();
    if (value === null || value === undefined) return null;
    if (Array.isArray(value)) {
      if (value.length > 512) throw new RangeError();
      return value.map((item) => visit(item, depth + 1, enabled));
    }
    if (typeof value === 'object') {
      if (Buffer.isBuffer(value) || value instanceof Date) return MASK;
      const out: Record<string, Json> = Object.create(null);
      for (const key in value) {
        if (!Object.hasOwn(value, key)) continue;
        remaining -= key.length + 3;
        if (
          remaining < 0 ||
          key.length > 128 ||
          visible(key) === MASK ||
          key.includes('\0') ||
          !key.isWellFormed()
        )
          throw new RangeError();
        out[key] = allowed(key, fields)
          ? visit((value as Record<string, unknown>)[key], depth + 1, true)
          : MASK;
      }
      return out;
    }
    if (!enabled) return MASK;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value))
      return Math.abs(value) < 1e12 ? value : MASK;
    if (typeof value === 'string') {
      remaining -= value.length;
      if (remaining < 0 || value.includes('\0') || !value.isWellFormed()) throw new RangeError();
      return visible(value);
    }
    return MASK;
  }
  try {
    const body = visit(input, 0, false);
    if (Buffer.byteLength(JSON.stringify(body)) <= MAX_BYTES) return { body };
  } catch {
    /* Fail closed for cyclic, unreadable or unbounded values. */
  }
  return { body: null, omitted: 'too large' };
}

export function capturedBody(value: Snapshot) {
  return value.body === null && !value.jsonNull ? undefined : value.body;
}

export function parseBody(raw: string, type: string | undefined, fields: string[]): Snapshot {
  if (!raw) return { body: null };
  if (Buffer.byteLength(raw) > MAX_BYTES) return { body: null, omitted: 'too large' };
  if (/^application\/(?:[\w.-]+\+)?json\b/i.test(type ?? '')) {
    try {
      return snapshot(JSON.parse(raw), fields);
    } catch {
      /* Never fall back to text. */
    }
  }
  return { body: null, omitted: 'unsupported format' };
}
export function headers(source: Record<string, unknown>): HeadersMap {
  const out: HeadersMap = {};
  for (const [key, raw] of Object.entries(source)) {
    const name = key.toLowerCase();
    if (
      ['authorization', 'cookie', 'set-cookie', 'x-api-key', 'proxy-authorization'].includes(name)
    )
      out[name] = MASK;
    if (name === 'content-type' && typeof raw === 'string') {
      const mime = raw.split(';')[0]!.trim().toLowerCase();
      if (
        /^(application\/(json|problem\+json|octet-stream|x-www-form-urlencoded)|text\/(plain|html)|multipart\/form-data)$/.test(
          mime,
        )
      )
        out[name] = mime;
    }
  }
  return out;
}
export function safeUrl(raw: string, fields: string[], external = false) {
  if (raw.length > 4096) return '/[OMITTED]';
  try {
    const url = external ? new URL(raw) : new URL('http://rewind.local' + raw);
    if (!['http:', 'https:'].includes(url.protocol)) return '/[OMITTED]';
    const path = url.pathname
      .split('/')
      .map((part, index, parts) => {
        const decoded = decodeURIComponent(part);
        const previous = decodeURIComponent(parts[index - 1] ?? '');
        if (
          /^(?:reset|verify|invite|login|magic-link)$/i.test(previous) ||
          restricted(previous) ||
          /%[\da-f]{2}|[\\/]/i.test(decoded) ||
          visible(decoded) === MASK ||
          decoded.length > 64 ||
          /^[\w-]{28,}$/.test(decoded)
        )
          return MASK;
        return part;
      })
      .join('/');
    const query = new URLSearchParams();
    for (const [key, value] of url.searchParams) {
      if (visible(key) === MASK || key.length > 128 || key.includes('\0') || !key.isWellFormed())
        return '/[OMITTED]';
      query.append(key, allowed(key, fields) ? visible(value) : MASK);
    }
    return (external ? url.origin : '') + path + (query.size ? '?' + query : '');
  } catch {
    return '/[OMITTED]';
  }
}

// Support single parameterized statements. Never try to strip literals with a partial SQL parser.
export function sqlInfo(args: unknown[]) {
  const config = args[0] as { text?: string; values?: unknown[] } | string | undefined;
  const text = typeof config === 'string' ? config : (config?.text ?? '');
  const values = args[1] ?? (typeof config === 'object' ? config?.values : undefined);
  const parameters = Array.isArray(values) ? values.length : 0;
  const command =
    /^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|BEGIN|COMMIT|ROLLBACK)\b/i
      .exec(text)?.[1]
      ?.toUpperCase() ?? 'SQL';
  const safe =
    command !== 'SQL' &&
    text.length <= 2048 &&
    !/--|\/\*|\$[^1-9]|\b\d/.test(text.replace(/\$[1-9]\d*/g, '?')) &&
    /^[a-zA-Z0-9_\s$,.()=*+<>!:\/-]+;?$/.test(text.trim());
  return {
    statement: safe ? text.trim().replace(/\s+/g, ' ') : command + ' [OMITTED]',
    command,
    parameters,
  };
}
