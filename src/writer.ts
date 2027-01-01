import { setTimeout as delay } from 'node:timers/promises';

type Entry = {
  values: (string | number)[];
  bytes: number;
  resolve: () => void;
  reject: (reason: unknown) => void;
};

const BATCH_ROWS = 32;
const BATCH_BYTES = 1024 * 1024;
const MAX_ROWS = 4096;
const MAX_BYTES = 8 * BATCH_BYTES;

function transient(error: unknown) {
  const code = (error as { code?: string })?.code ?? '';
  return (
    /^(08|57P0[123]|40001|40P01|53300|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE)/.test(code) ||
    (error instanceof Error &&
      /connection terminated|timeout exceeded when trying to connect/i.test(error.message))
  );
}

/** One writer preserves enqueue order across batches. The count and byte budget include retries. */
export class BatchWriter {
  private entries: Entry[] = [];
  private bytes = 0;
  private pending = 0;
  private closed = false;
  private resumeAt = 0;
  private draining?: Promise<void>;
  constructor(private insert: (rows: Entry['values'][]) => Promise<void>) {}

  enqueue(values: Entry['values']) {
    const bytes = values.reduce<number>((sum, v) => sum + Buffer.byteLength(String(v)), 0);
    if (Date.now() < this.resumeAt)
      return Promise.reject(new Error('Recording database unavailable'));
    if (this.closed || this.pending >= MAX_ROWS || this.bytes + bytes > MAX_BYTES)
      return Promise.reject(new Error('Recording writer at capacity or closed'));
    this.pending++;
    this.bytes += bytes;
    const result = new Promise<void>((resolve, reject) => {
      this.entries.push({ values, bytes, resolve, reject });
    });
    this.start();
    return result;
  }

  private start() {
    if (this.draining) return;
    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      if (this.entries.length) this.start();
    });
  }

  private async drain() {
    // Collect a short burst without sleeping between batches when there is a backlog.
    await delay(4);
    while (this.entries.length) {
      let bytes = 0;
      const batch: Entry[] = [];
      while (batch.length < BATCH_ROWS && this.entries.length) {
        const next = this.entries[0]!;
        if (batch.length && bytes + next.bytes > BATCH_BYTES) break;
        batch.push(this.entries.shift()!);
        bytes += next.bytes;
      }
      if (Date.now() < this.resumeAt) {
        for (const row of batch) row.reject(new Error('Recording database unavailable'));
      } else await this.write(batch);
      this.pending -= batch.length;
      this.bytes -= bytes;
    }
  }

  private async write(batch: Entry[]): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.insert(batch.map((entry) => entry.values));
        for (const row of batch) row.resolve();
        return;
      } catch (error) {
        // A connection failure after COMMIT is ambiguous. Duplicate IDs are safe to retry.
        if (attempt < 2 && transient(error)) {
          await delay(100 * 3 ** attempt + Math.random() * 40);
          continue;
        }
        if (transient(error)) this.resumeAt = Date.now() + 1500;
        // Isolate a malformed row without discarding valid neighbors.
        if (batch.length > 1 && /^22/.test((error as { code?: string })?.code ?? '')) {
          const mid = Math.floor(batch.length / 2);
          await this.write(batch.slice(0, mid));
          await this.write(batch.slice(mid));
        } else {
          for (const row of batch) row.reject(error);
        }
        return;
      }
    }
  }

  async close() {
    this.closed = true;
    while (this.draining) await this.draining;
  }
}
