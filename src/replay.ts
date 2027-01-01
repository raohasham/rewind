import { capturedBody } from './privacy.js';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Change, Comparison, Json, Recording, ResponseSnapshot } from './types.js';

export type Target = { version: string; module: string; image?: string; service?: string };
export class ReplayError extends Error {}

export function compare(before: ResponseSnapshot, after: ResponseSnapshot) {
  const changes: Change[] = [];
  let truncated = false;
  function walk(path: string, a?: Json, b?: Json) {
    if (a === b) return;
    if (
      a &&
      b &&
      typeof a === 'object' &&
      typeof b === 'object' &&
      Array.isArray(a) === Array.isArray(b)
    ) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const read = (value: typeof a) =>
          Object.hasOwn(value!, key) ? (value as Record<string, Json>)[key] : undefined;
        walk(path + '/' + key.replaceAll('~', '~0').replaceAll('/', '~1'), read(a), read(b));
      }
    } else if (changes.length < 100) changes.push({ path, before: a, after: b });
    else truncated = true;
  }
  walk('/status', before.status, after.status);
  walk('/headers', before.headers, after.headers);
  walk('/body', capturedBody(before), capturedBody(after));
  return { changes, truncated };
}
const worker = fileURLToPath(new URL('./worker.js', import.meta.url));
export async function replay(
  record: Recording,
  target: Target,
  timeout = target.image ? 30000 : 8000,
): Promise<Comparison> {
  if (
    record.incomplete ||
    record.request.omitted ||
    record.path.includes('[OMITTED]') ||
    record.path.startsWith('//')
  )
    throw new ReplayError('Recording is incomplete or uses an unsupported request format.');
  if (target.service && target.service !== record.service)
    throw new ReplayError('Target service does not match.');
  if (target.image && !/^[a-z0-9][\w./:@-]*$/i.test(target.image))
    throw new ReplayError('Invalid image.');
  if (!target.image && process.env.NODE_ENV === 'production')
    throw new ReplayError('Production consoles require a network-isolated replay image.');
  const command = target.image ? 'docker' : process.execPath;
  const args = target.image
    ? [
        'run',
        '--rm',
        '-i',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=32',
        '--memory=192m',
        '--cpus=1',
        '--user=1000:1000',
        '--entrypoint=/usr/bin/timeout',
        target.image,
        '--kill-after=1',
        String(timeout / 1000),
        'node',
        '--max-old-space-size=96',
        'dist/src/worker.js',
        target.module,
      ]
    : [
        '--permission',
        '--allow-fs-read=*',
        '--max-old-space-size=96',
        worker,
        resolve(target.module),
      ];
  return new Promise((accept, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: target.image ? process.env : { NODE_ENV: 'test', REWIND_REPLAY: '1', TZ: 'UTC' },
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new ReplayError('Replay timed out.'));
    }, timeout);
    child.stdin.on('error', () => {
      /* close handles early exits */
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (output.length > 256000) child.kill('SIGKILL');
      else output += chunk;
    });
    child.on('error', () => reject(new ReplayError('Runner unavailable. Check your target.')));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 124) return reject(new ReplayError('Replay timed out.'));
      if (code === 42)
        return reject(
          new ReplayError(
            'Blocked an unmatched dependency or network operation. Check the recorded call order and inputs.',
          ),
        );
      try {
        if (code !== 0) throw new Error();
        const { response, duration, unused } = JSON.parse(output);
        if (response.omitted || record.response.omitted)
          return reject(
            new ReplayError(
              'Cannot compare an omitted response. Use JSON within the capture limit.',
            ),
          );
        accept({
          version: target.version,
          response,
          duration,
          unused,
          ...compare(record.response, response),
        });
      } catch {
        reject(new ReplayError('Replay failed. Check the configured Express module and runner.'));
      }
    });
    child.stdin.end(JSON.stringify(record));
  });
}
