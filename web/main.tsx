import '@fontsource-variable/inter';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import '@fontsource/ibm-plex-mono/600.css';
import './style.css';
import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDownLeft,
  ArrowUpRight,
  ArrowLeft,
  BookOpen,
  Box,
  Download,
  Link2,
  Eye,
  ChartNoAxesGantt,
  Check,
  ChevronDown,
  Clock3,
  Filter,
  GitBranch,
  GitCompareArrows,
  KeyRound,
  LoaderCircle,
  LogOut,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { Recording, Summary, Comparison, ResponseSnapshot } from '../src/types.js';
import { Timeline } from './timeline.js';
import { Body, Code, CopyButton, Method, Modal, ms, Select, Status, time } from './ui.js';

type Config = {
  role: 'operator' | 'viewer';
  services: string[];
  targets: { version: string; service?: string }[];
};
type Page = { rows: Summary[]; more: boolean };
let token = sessionStorage.getItem('rewind.token') ?? '';
async function api<T>(path: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch('/api/' + path, {
    ...options,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  });
  if (res.status === 401) {
    if (sessionStorage.getItem('rewind.token')) logout();
    throw Error('Enter a valid access token.');
  }
  if (res.status === 429) throw Error('Too many requests. Try again in a minute.');
  const data = await res.json();
  if (!res.ok) throw Error(data.error || 'Unable to load recordings.');
  return data;
}
function logout() {
  sessionStorage.removeItem('rewind.token');
  location.reload();
}
const brand = (
  <div className="brand">
    <img alt="" src="/mark.svg" />
    Rewind
  </div>
);
const loader = (
  <div className="empty" role="status">
    <LoaderCircle className="spin" />
    Loading…
  </div>
);
function App() {
  const [config, setConfig] = useState<Config>(),
    [error, setError] = useState<string>(),
    [value, setValue] = useState('');
  async function connect() {
    try {
      setError(undefined);
      setConfig(await api<Config>('config'));
      if (token) sessionStorage.setItem('rewind.token', token);
    } catch (e) {
      const message = (e as Error).message;
      setError(!token && message === 'Enter a valid access token.' ? '' : message);
    }
  }
  useEffect(() => {
    void connect();
  }, []);
  if (config) return <Explorer config={config} />;
  if (error === undefined) return loader;
  return (
    <form
      className="login panel"
      onSubmit={(e) => {
        e.preventDefault();
        token = value;
        void connect();
      }}
    >
      {brand}
      <h2>Connect to your console</h2>
      <label>
        Access token
        <input
          type="password"
          required
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setError('');
          }}
          placeholder="REWIND_TOKEN"
        />
      </label>
      {error && (
        <p className="notice" role="alert">
          {error}
        </p>
      )}
      <button className="primary">
        <KeyRound />
        Connect
      </button>
    </form>
  );
}
const times = {
  '15': 'Last 15 minutes',
  '60': 'Last hour',
  '360': 'Last 6 hours',
  '1440': 'Last 24 hours',
  '10080': 'Last 7 days',
  '0': 'All time',
};
const methods = Object.fromEntries(
  ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'].map((k) => [k, k]),
);
const statuses = {
  '2': '2xx · Success',
  '3': '3xx · Redirect',
  '4': '4xx · Client error',
  '5': '5xx · Server error',
};
function Explorer({ config }: { config: Config }) {
  const [linked] = useState(() =>
    /^#[0-9a-f-]{36}$/i.test(location.hash) ? location.hash.slice(1) : '',
  );
  const [service, setService] = useState(config.services.length === 1 ? config.services[0]! : '');
  const [minutes, setMinutes] = useState(token && !linked ? '60' : '0'),
    [status, setStatus] = useState(''),
    [method, setMethod] = useState('');
  const [search, setSearch] = useState(linked),
    [filters, setFilters] = useState(false),
    [guide, setGuide] = useState(false);
  const [live, setLive] = useState(!linked),
    [refresh, update] = useState(0);
  const [page, setPage] = useState<Page>(),
    [id, setId] = useState(''),
    [record, setRecord] = useState<Recording>();
  const [retry, retryDetail] = useState(0);
  const [error, setError] = useState(''),
    [detailError, setDetailError] = useState(''),
    [mobile, setMobile] = useState(!!linked);
  const [busy, setBusy] = useState(false);
  const query = useRef<HTMLInputElement>(null);
  const filter = new URLSearchParams({ search, service, method, status, minutes }).toString();
  const prev = useRef(filter);
  const [cursor, setCursor] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.key === '/' && !guide && document.activeElement !== query.current) {
        e.preventDefault();
        setMobile(false);
        query.current?.focus();
      }
      if (e.key === 'Escape') {
        setFilters(false);
        query.current?.blur();
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [guide]);
  useEffect(() => {
    const controller = new AbortController();
    const changed = prev.current !== filter;
    if (changed) {
      prev.current = filter;
      setHistory([]);
      setCursor('');
    }
    let fetching = false;
    async function fetchPage() {
      if (fetching) return;
      fetching = true;
      setBusy(true);
      try {
        const result = await api<Page>(
          'requests?' + filter + '&after=' + encodeURIComponent(changed ? '' : cursor),
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setPage(result);
        setError('');
        setId((old) => (result.rows.some((x) => x.id === old) ? old : (result.rows[0]?.id ?? '')));
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        fetching = false;
        if (!controller.signal.aborted) setBusy(false);
      }
    }
    const delay = setTimeout(fetchPage, changed ? 180 : 0);
    const timer =
      live && !cursor
        ? setInterval(() => {
            if (!document.hidden) void fetchPage();
          }, 6000)
        : undefined;
    return () => {
      controller.abort();
      clearTimeout(delay);
      clearInterval(timer);
    };
  }, [filter, live, refresh, cursor]);
  useEffect(() => {
    setDetailError('');
    setRecord(undefined);
    if (!id) return;
    const controller = new AbortController();
    api<Recording>('requests/' + id, { signal: controller.signal })
      .then((value) => {
        if (!controller.signal.aborted) setRecord(value);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setDetailError(e.message);
      });
    return () => controller.abort();
  }, [id, retry]);
  const count = Number(!!method) + Number(!!status);
  const last = page?.rows.at(-1);
  return (
    <>
      <header>
        <div className="wrap top">
          {brand}
          <span className="separator" />
          <Select
            label="Service"
            value={service}
            onChange={setService}
            className="service"
            icon={<Box />}
            options={{
              '': 'All services',
              ...Object.fromEntries(config.services.map((s) => [s, s])),
            }}
          />
          <div className="grow" />
          <button
            className={'live ' + (live && !error ? 'on' : '')}
            onClick={() => {
              setLive(!live);
              if (!live) {
                setCursor('');
                setHistory([]);
              }
            }}
            title={live ? 'Pause updates' : 'Resume live updates'}
          >
            <i />
            {live ? (error ? 'Retrying' : 'Live') : 'Paused'}
            {live ? <Pause /> : <Play />}
          </button>
          <span className="separator right" />
          <button className="guide" onClick={() => setGuide(true)} aria-label="Guide">
            <BookOpen />
            <span>Guide</span>
          </button>
          {token && (
            <button className="icon" title="Sign out" aria-label="Sign out" onClick={logout}>
              <LogOut />
            </button>
          )}
        </div>
      </header>
      <main className={'wrap ' + (mobile ? 'showDetails' : '')}>
        <div className="title">
          <h1>Requests</h1>
          {page && (
            <span className="count">
              {page.rows.length}
              {page.more ? '+' : ''}
            </span>
          )}
          <div className="grow" />
          <Select
            label="Time range"
            value={minutes}
            options={times}
            onChange={setMinutes}
            icon={<Clock3 />}
          />
          <button
            className="outline refresh"
            onClick={() => update((n) => n + 1)}
            aria-label="Refresh requests"
          >
            <RefreshCw className={busy ? 'spin' : ''} />
          </button>
        </div>
        {error && (
          <p className="notice" role="alert">
            {error}
          </p>
        )}
        <div className="layout">
          <aside className="panel">
            <div className="tools">
              <div className="search">
                <Search />
                <input
                  aria-label="Search requests"
                  placeholder="Search requests..."
                  value={search}
                  ref={query}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {search ? (
                  <button className="icon" aria-label="Clear search" onClick={() => setSearch('')}>
                    <X />
                  </button>
                ) : (
                  <kbd>/</kbd>
                )}
              </div>
              <button
                className={'outline filterBtn ' + (count || filters ? 'active' : '')}
                aria-label="Filter requests"
                aria-expanded={filters}
                onClick={() => setFilters(!filters)}
              >
                <Filter />
                {count || null}
              </button>
            </div>
            {filters && (
              <div className="filters">
                <Select
                  label="Method"
                  value={method}
                  onChange={setMethod}
                  options={{ '': 'All methods', ...methods }}
                />
                <Select
                  label="Status"
                  value={status}
                  onChange={setStatus}
                  options={{ '': 'All statuses', ...statuses }}
                />
                <button
                  className="link"
                  onClick={() => {
                    setMethod('');
                    setStatus('');
                  }}
                >
                  Clear
                </button>
              </div>
            )}
            <div className="list">
              {!page && !error ? (
                loader
              ) : page?.rows.length ? (
                page.rows.map((row) => (
                  <button
                    className="row"
                    key={row.id}
                    aria-pressed={row.id === id}
                    onClick={() => {
                      setId(row.id);
                      setLive(false);
                      setMobile(true);
                    }}
                  >
                    <span>
                      <Method name={row.method} />
                      <strong title={row.path}>{row.path}</strong>
                      <Status code={row.status} />
                    </span>
                    <span className="secondary">
                      {time(row.startedAt)}
                      <span className="dot" /> {ms(row.duration)}
                      <span className="grow" />
                      <span className="rowId">{row.id.slice(0, 8)}</span>
                    </span>
                  </button>
                ))
              ) : (
                <div className="empty">
                  <Search />
                  No requests found
                  <button
                    className="link"
                    onClick={() => {
                      setSearch('');
                      setStatus('');
                      setMethod('');
                      setMinutes('0');
                      setService('');
                      setCursor('');
                      setHistory([]);
                    }}
                  >
                    Clear filters
                  </button>
                </div>
              )}
            </div>
            {(page?.more || cursor) && (
              <div className="paging">
                <button
                  disabled={!cursor}
                  onClick={() => {
                    setCursor(history.at(-1) ?? '');
                    setHistory(history.slice(0, -1));
                  }}
                >
                  Newer
                </button>
                Page {history.length + 1}
                <button
                  disabled={!page?.more || !last}
                  onClick={() => {
                    setHistory([...history, cursor]);
                    setCursor(last!.startedAt + '|' + last!.id);
                    setLive(false);
                  }}
                >
                  Older
                </button>
              </div>
            )}
          </aside>
          <div className="detail panel">
            <button className="back" onClick={() => setMobile(false)}>
              <ArrowLeft />
              All requests
            </button>
            {detailError ? (
              <div className="empty" role="alert">
                {detailError}
                <button className="link" onClick={() => retryDetail((n) => n + 1)}>
                  Retry request
                </button>
              </div>
            ) : record ? (
              <Details
                key={record.id}
                record={record}
                viewer={config.role === 'viewer'}
                targets={config.targets
                  .filter((t) => !t.service || t.service === record.service)
                  .map((t) => t.version)}
              />
            ) : id ? (
              loader
            ) : (
              <div className="empty">Select a request to inspect its timeline.</div>
            )}
          </div>
        </div>
      </main>
      {guide && (
        <Modal title="Using Rewind" close={() => setGuide(false)}>
          <p>
            Select a request to pause live updates. Copy a link to reopen it, or download the
            sanitized recording for offline replay. Treat downloads as sensitive. Search by path,
            request ID or trace ID. Press <kbd>/</kbd> to focus search.
          </p>
          <h3>Inspect a span</h3>
          <p>
            Select any timeline row to see the captured SQL, result or HTTP exchange. Sensitive
            values are replaced with [REDACTED].
          </p>
          <h3>Replay a request</h3>
          <p>
            Choose a configured build and run it against recorded dependencies. Compare shows
            differences in the captured response fields. Redacted input, unused calls or
            time-dependent logic can affect the result.
          </p>
          {!token && (
            <p className="note">
              Demo workspace · Synthetic storefront traffic. Try the failed checkout on v1.8.3.
            </p>
          )}
        </Modal>
      )}
    </>
  );
}

const tabs = [
  ['Timeline', ChartNoAxesGantt],
  ['Request', ArrowUpRight],
  ['Response', ArrowDownLeft],
  ['Compare', GitCompareArrows],
] as const;
function download(record: Recording) {
  const link = document.createElement('a');
  link.download = record.id + '.rewind.json';
  link.href = URL.createObjectURL(new Blob([JSON.stringify(record)], { type: 'application/json' }));
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function Details({
  record: r,
  targets,
  viewer,
}: {
  record: Recording;
  targets: string[];
  viewer: boolean;
}) {
  const [tab, setTab] = useState('Timeline'),
    [running, setRunning] = useState(false),
    [choose, setChoose] = useState(false);
  const [version, setVersion] = useState(targets[0] ?? ''),
    [result, setResult] = useState<Comparison>(),
    [error, setError] = useState('');
  async function replay() {
    setRunning(true);
    setError('');
    setTab('Compare');
    setResult(undefined);
    setChoose(false);
    try {
      setResult(
        await api<Comparison>('requests/' + r.id + '/replay', {
          method: 'POST',
          body: JSON.stringify({ version }),
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRunning(false);
    }
  }
  const body = tab === 'Request' ? r.request : r.response;
  return (
    <>
      <div className="summary">
        <div className="primaryRow">
          <Method name={r.method} />
          <h2 title={r.path}>{r.path}</h2>
          <Status code={r.status} long />
          <div className="grow" />
          {viewer ? (
            <span className="readOnly">
              <Eye />
              Read only
            </span>
          ) : (
            <div className="split">
              <button
                className="primary"
                disabled={!version || running || r.incomplete || !!r.request.omitted}
                title={version ? 'Replay on ' + version : 'No configured builds'}
                onClick={replay}
              >
                {running ? <LoaderCircle className="spin" /> : <Play fill="currentColor" />}
                {running ? 'Running' : 'Replay'}
              </button>
              <button
                className="primary arrow"
                aria-label="Choose replay build"
                disabled={running || r.incomplete || !!r.request.omitted}
                onClick={() => setChoose(true)}
              >
                <ChevronDown />
              </button>
            </div>
          )}
        </div>
        <div className="metadata">
          <span>
            <Clock3 />
            {ms(r.duration)}
          </span>
          <b />
          <span>
            {new Date(r.startedAt).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })},{' '}
            {time(r.startedAt)}
          </span>
          <b />
          <span>
            <GitBranch />
            {r.version}
          </span>
          <b />
          <span title={r.traceId}>
            Trace {r.traceId.slice(0, 8)}
            <CopyButton label="Copy trace ID" value={r.traceId} />
          </span>
          <span className="recordTools">
            <CopyButton
              label="Copy recording link"
              icon={<Link2 />}
              value={location.origin + location.pathname + '#' + r.id}
            />
            <button
              className="icon"
              title="Download sanitized recording"
              aria-label="Download sanitized recording"
              onClick={() => download(r)}
            >
              <Download />
            </button>
          </span>
        </div>
      </div>
      <div className="tabs">
        {tabs
          .filter(([name]) => !viewer || name !== 'Compare')
          .map(([name, Icon]) => (
            <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
              <Icon />
              {name}
            </button>
          ))}
      </div>
      {(r.incomplete || r.request.omitted) && (
        <p className="notice">Capture incomplete. Replay is disabled for this recording.</p>
      )}
      {tab === 'Timeline' ? (
        <Timeline record={r} />
      ) : tab === 'Compare' ? (
        <section className="content">
          {running ? (
            <div className="empty" role="status">
              <LoaderCircle className="spin" />
              Replaying on {version}…
            </div>
          ) : error ? (
            <p role="alert" className="notice">
              {error}
            </p>
          ) : result ? (
            <Diff result={result} record={r} />
          ) : (
            <div className="empty">
              <GitCompareArrows />
              Replay this request to compare responses.
              <button
                className="outline"
                disabled={r.incomplete || !!r.request.omitted}
                onClick={() => setChoose(true)}
              >
                Choose build
              </button>
            </div>
          )}
        </section>
      ) : (
        <section className="content">
          <h3>{tab} body</h3>
          <Body value={body} />
          <h3>Headers</h3>
          <Code data={body.headers} />
          {tab === 'Request' && (
            <>
              <h3>Recording details</h3>
              <Code
                data={{
                  id: r.id,
                  traceId: r.traceId,
                  service: r.service,
                  version: r.version,
                  startedAt: r.startedAt,
                }}
              />
            </>
          )}
        </section>
      )}
      {choose && (
        <Modal title="Replay request" close={() => setChoose(false)}>
          {targets.length ? (
            <>
              <p>
                Run {r.method} {r.path} against a local build using the recorded database results
                and HTTP responses.
              </p>
              {targets.map((v) => (
                <button
                  key={v}
                  className="pick"
                  aria-pressed={v === version}
                  onClick={() => setVersion(v)}
                >
                  <GitBranch />
                  {v}
                  {v === r.version && ' · Recorded version'}
                  <div className="grow" />
                  {v === version && <Check />}
                </button>
              ))}
              <button className="primary run" onClick={replay}>
                <Play />
                Replay on {version}
              </button>
            </>
          ) : (
            <p>
              No replay builds configured for {r.service}. Configure REWIND_TARGETS on your local
              console.
            </p>
          )}
        </Modal>
      )}
    </>
  );
}
function Diff({ record, result }: { record: Recording; result: Comparison }) {
  const side = (version: string, res: ResponseSnapshot) => (
    <div>
      <div className="hrow">
        <strong>{version}</strong>
        <Status code={res.status} />
      </div>
      <Body value={res} />
    </div>
  );
  return (
    <>
      <div className="hrow">
        <h3>
          {result.changes.length
            ? result.changes.length + (result.truncated ? '+' : '') + ' changes'
            : 'No differences in captured fields'}
        </h3>
        <small>Replay · {ms(result.duration)}</small>
      </div>
      {result.unused > 0 && <p className="notice">{result.unused} unused dependencies</p>}
      <div className="diffs">
        {result.changes.map((c) => (
          <div key={c.path}>
            <code>{c.path}</code>
            <del>{JSON.stringify(c.before) ?? '—'}</del>
            <ins>{JSON.stringify(c.after) ?? '—'}</ins>
          </div>
        ))}
      </div>
      <div className="sides">
        {side(record.version, record.response)}
        {side(result.version, result.response)}
      </div>
      <p className="note">
        <ShieldCheck />
        Only captured fields are compared. Redacted values may affect replay.
      </p>
    </>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
