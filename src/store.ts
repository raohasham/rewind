import pg from 'pg';
import { BatchWriter } from './writer.js';
import type { Filter, Recording, Store, Summary } from './types.js';

const recordingId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const schema = `
CREATE TABLE IF NOT EXISTS rewind_recordings (
  id uuid PRIMARY KEY,
  started_at timestamptz NOT NULL,
  service text NOT NULL,
  method text NOT NULL,
  status smallint NOT NULL,
  path text NOT NULL,
  summary jsonb NOT NULL,
  recording jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS rewind_time ON rewind_recordings(started_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS rewind_service_time ON rewind_recordings(service,started_at DESC,id DESC);
`;

export function summarize(record: Recording): Summary {
  const { id, traceId, startedAt, service, method, status, duration, path, version } = record;
  return { id, traceId, startedAt, service, method, status, duration, path, version };
}

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;
  private closing?: Promise<void>;
  // The same recording always reaches the same queue, including after an ambiguous commit.
  private readonly writers = Array.from(
    { length: 4 },
    () =>
      new BatchWriter(async (rows) => {
        const placeholders = rows.map(
          (values, i) => '(' + values.map((_, j) => '$' + (i * 8 + j + 1)).join(',') + ')',
        );
        await this.pool.query({
          name: 'rewind_insert_v1_' + rows.length,
          text:
            'INSERT INTO rewind_recordings(id,started_at,service,method,status,path,summary,recording) VALUES ' +
            placeholders.join(',') +
            ' ON CONFLICT(id) DO NOTHING',
          values: rows.flat(),
        });
      }),
  );
  constructor(url = process.env.REWIND_DATABASE_URL) {
    if (!url) throw new Error('Set REWIND_DATABASE_URL to a dedicated Rewind database');
    this.pool = new pg.Pool({
      connectionString: url,
      max: 4,
      connectionTimeoutMillis: 2000,
      statement_timeout: 5000,
      query_timeout: 6000,
      allowExitOnIdle: true,
      application_name: 'rewind',
    });
    this.pool.on('error', () => console.error('Rewind lost an idle database connection'));
  }
  async migrate() {
    await this.pool.query(schema);
  }
  async put(record: Recording) {
    const { id, startedAt, service, method, status, path } = record;
    const index = (Number.parseInt(id.slice(-4), 16) || 0) % this.writers.length;
    await this.writers[index]!.enqueue([
      id,
      startedAt,
      service,
      method,
      status,
      path,
      JSON.stringify(summarize(record)),
      JSON.stringify(record),
    ]);
  }
  async ready() {
    await this.pool.query('SELECT summary, recording FROM rewind_recordings LIMIT 0');
  }
  async get(id: string) {
    const result = await this.pool.query<{ recording: Recording }>(
      'SELECT recording FROM rewind_recordings WHERE id=$1',
      [id],
    );
    return result.rows[0]?.recording;
  }
  async list(filter: Filter) {
    const args: unknown[] = [];
    const bind = (value: unknown) => '$' + args.push(value);
    const terms: string[] = ['true'];
    if (filter.service) terms.push('service=' + bind(filter.service));
    if (filter.method) terms.push('method=' + bind(filter.method));
    if (filter.status) terms.push('status / 100 =' + bind(filter.status));
    if (filter.since) terms.push('started_at >= ' + bind(filter.since));
    // Full IDs are used by shared links. Use the primary key even for an all-time search.
    if (filter.search && recordingId.test(filter.search)) {
      terms.push('id=' + bind(filter.search));
    } else if (filter.search) {
      const query = bind(filter.search);
      terms.push(
        `(strpos(lower(path),lower(${query}))>0 OR strpos(id::text,lower(${query}))>0 OR strpos(summary->>'traceId',lower(${query}))>0)`,
      );
    }
    if (filter.cursor)
      terms.push(`(started_at,id)<(${bind(filter.cursor.startedAt)},${bind(filter.cursor.id)})`);
    const result = await this.pool.query<{ summary: Summary }>(
      `SELECT summary FROM rewind_recordings WHERE ${terms.join(' AND ')} ORDER BY started_at DESC,id DESC LIMIT ${bind(filter.limit)}`,
      args,
    );
    return result.rows.map((row) => row.summary);
  }
  async services() {
    return (
      await this.pool.query<{ service: string }>(
        'SELECT DISTINCT service FROM rewind_recordings ORDER BY service LIMIT 200',
      )
    ).rows.map((r) => r.service);
  }
  async prune(days: number) {
    if (!Number.isInteger(days) || days < 1)
      throw new RangeError('Retention must be a positive number of days');
    let deleted = 0;
    for (;;) {
      const result = await this.pool.query(
        `DELETE FROM rewind_recordings WHERE id IN (SELECT id FROM rewind_recordings WHERE started_at < now() - make_interval(days=>$1) LIMIT 1000)`,
        [days],
      );
      deleted += result.rowCount ?? 0;
      if (result.rowCount !== 1000) return deleted;
    }
  }
  close() {
    return (this.closing ??= Promise.all(this.writers.map((w) => w.close())).then(() =>
      this.pool.end(),
    ));
  }
}

/** Bounded volatile store for local development and tests. */
export class MemoryStore implements Store {
  private rows = new Map<string, Recording>();
  constructor(private capacity = 200) {}
  async put(row: Recording) {
    if (this.rows.has(row.id)) return;
    this.rows.set(row.id, structuredClone(row));
    if (this.rows.size > this.capacity) this.rows.delete(this.rows.keys().next().value!);
  }
  async get(id: string) {
    return structuredClone(this.rows.get(id));
  }
  async services() {
    return [...new Set([...this.rows.values()].map((r) => r.service))].sort();
  }
  async list(f: Filter) {
    const c = f.cursor;
    return [...this.rows.values()]
      .filter(
        (r) =>
          (!f.service || r.service === f.service) &&
          (!f.method || r.method === f.method) &&
          (!f.status || Math.floor(r.status / 100) === f.status) &&
          (!f.since || r.startedAt >= f.since) &&
          (!f.search ||
            (recordingId.test(f.search)
              ? r.id.toLowerCase() === f.search.toLowerCase()
              : [r.path, r.id, r.traceId].some((s) =>
                  s.toLowerCase().includes(f.search!.toLowerCase()),
                ))) &&
          (!c || r.startedAt < c.startedAt || (r.startedAt === c.startedAt && r.id < c.id)),
      )
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt) || b.id.localeCompare(a.id))
      .slice(0, f.limit)
      .map(summarize);
  }
}
