export type Json = string | boolean | number | null | Json[] | { [key: string]: Json };
export type HeadersMap = Record<string, string>;

export interface Snapshot {
  /** Explicit JSON null. Older captures also used body: null for absent bodies. */
  jsonNull?: true;
  body: Json;
  omitted?: 'too large' | 'unsupported format' | 'incomplete';
}
export interface ResponseSnapshot extends Snapshot {
  status: number;
  headers: HeadersMap;
}

interface Timing {
  offset: number;
  duration: number;
  error?: 'query failed' | 'fetch failed' | 'incomplete';
}

export interface QuerySpan extends Timing, Snapshot {
  kind: 'db';
  statement: string;
  command: string;
  rowCount: number | null;
  parameters: number;
}
export interface HttpSpan extends Timing {
  kind: 'http';
  method: string;
  url: string;
  input: Snapshot;
  response: ResponseSnapshot;
}
export type Dependency = QuerySpan | HttpSpan;

export interface Summary {
  id: string;
  traceId: string;
  version: string;
  service: string;
  startedAt: string;
  duration: number;
  method: string;
  path: string;
  status: number;
}
export interface Recording extends Summary {
  request: Snapshot & { headers: HeadersMap };
  response: ResponseSnapshot;
  spans: Dependency[];
  fields: string[];
  incomplete: boolean;
}

export interface Filter {
  service?: string;
  search?: string;
  method?: string;
  status?: number;
  since?: string;
  cursor?: Pick<Summary, 'startedAt' | 'id'>;
  limit: number;
}
export interface Store {
  ready?(): Promise<void>;
  put(record: Recording): Promise<void>;
  get(id: string): Promise<Recording | undefined>;
  list(filter: Filter): Promise<Summary[]>;
  services(): Promise<string[]>;
}
export interface Change {
  path: string;
  before?: Json;
  after?: Json;
}
export interface Comparison {
  unused: number;
  version: string;
  duration: number;
  response: ResponseSnapshot;
  changes: Change[];
  truncated: boolean;
}
