import { useState } from 'react';
import { Database, Globe2, ArrowRightLeft, Clock3 } from 'lucide-react';
import type { Dependency, Recording } from '../src/types.js';
import { Body, Code, Status, ms } from './ui.js';

function label(s: Dependency, full = false) {
  if (s.kind === 'db') {
    const table = /\b(?:FROM|INTO|UPDATE)\s+([\w.]+)/i.exec(s.statement)?.[1];
    return s.command + (table ? ' ' + table : ' query');
  }
  return s.method + ' ' + s.url.replace(/^https?:\/\//, '').split(full ? '?' : '/')[0];
}
function icon(s?: Dependency) {
  return s?.kind === 'http' ? <Globe2 /> : s?.kind === 'db' ? <Database /> : <ArrowRightLeft />;
}
function tint(s?: Dependency) {
  if (!s) return 'rootSpan';
  return s.error || (s.kind === 'http' && s.response.status >= 400) ? 'failure' : s.kind;
}
function Inspector({ span, record }: { span?: Dependency; record: Recording }) {
  const [part, setPart] = useState(0);
  const tabs = span?.kind === 'db' ? ['Query', 'Result'] : ['Response', 'Request', 'Headers'];
  const res = span?.kind === 'http' ? span.response : record.response;
  return (
    <section className={'inspector ' + tint(span)}>
      <div className="spanTitle">
        {icon(span)}
        <strong>{span ? label(span, true) : record.method + ' ' + record.path}</strong>
        {span?.kind !== 'db' ? (
          <Status code={res.status} long />
        ) : (
          <small>{span.rowCount ?? 0} rows</small>
        )}
        <span className="grow" />
        <span className="subtime">
          <Clock3 />
          {ms(span?.duration ?? record.duration)}
        </span>
      </div>
      {span?.error ? (
        <p className="notice">{span.error}</p>
      ) : (
        <>
          <div className="minorTabs">
            {tabs.map((t, i) => (
              <button aria-pressed={i === part} key={t} onClick={() => setPart(i)}>
                {t}
              </button>
            ))}
          </div>
          {span?.kind === 'db' ? (
            part === 0 ? (
              <Code data={span.statement} raw />
            ) : (
              <Body value={span} />
            )
          ) : part === 2 ? (
            <Code data={res.headers} />
          ) : (
            <Body value={part === 0 ? res : (span?.input ?? record.request)} />
          )}
        </>
      )}
    </section>
  );
}

export function Timeline({ record: r }: { record: Recording }) {
  const [selected, select] = useState(r.spans.findLastIndex((s) => tint(s) === 'failure'));
  const ticks = [0, 1, 2, 3, 4];
  const full = Math.max(1, r.duration, ...r.spans.map((s) => s.offset + s.duration));
  return (
    <>
      <div className="timeline">
        <div className="track header">
          <span>Span name</span>
          <div className="axis">
            {ticks.map((t) => (
              <span key={t}>{ms((full * t) / 4)}</span>
            ))}
          </div>
          <span>Duration</span>
        </div>
        {[undefined, ...r.spans].map((s, i) => {
          const title = s ? label(s) : r.method + ' ' + r.path;
          return (
            <button
              key={i}
              className={'track ' + tint(s) + (i ? ' child' : '')}
              aria-pressed={selected === i - 1}
              onClick={() => select(i - 1)}
            >
              <span className="spanName">
                {i > 0 && <i />}
                {icon(s)}
                <span title={title}>{title}</span>
              </span>
              <span className="rail">
                <span
                  className="bar"
                  style={{
                    left: (100 * (s?.offset ?? 0)) / full + '%',
                    width: (100 * (s?.duration ?? r.duration)) / full + '%',
                  }}
                />
              </span>
              <span className="length">{ms(s?.duration ?? r.duration)}</span>
            </button>
          );
        })}
      </div>
      <Inspector key={selected} record={r} span={r.spans[selected]} />
    </>
  );
}
