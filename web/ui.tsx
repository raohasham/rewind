import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Check, ChevronDown, Copy, X } from 'lucide-react';
import type { Json, Snapshot } from '../src/types.js';

export const ms = (n: number) =>
  n >= 1000
    ? (n / 1000).toFixed(2) + ' s'
    : Math.max(0, n).toLocaleString('en-US', { maximumFractionDigits: 1 }) + ' ms';
export const time = (s: string) => new Date(s).toLocaleTimeString('en-GB', { hour12: false });
const labels: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  202: 'Accepted',
  204: 'No Content',
  301: 'Moved Permanently',
  302: 'Found',
  304: 'Not Modified',
  400: 'Bad Request',
  401: 'Unauthorized',
  402: 'Payment Required',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  499: 'Client Closed Request',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};
export function Status({ code, long = false }: { code: number; long?: boolean }) {
  return (
    <span className={'status s' + Math.floor(code / 100)}>
      {code || 'Failed'}
      {long && labels[code] ? ' ' + labels[code] : ''}
    </span>
  );
}
export function Method({ name }: { name: string }) {
  return <span className={'method ' + name}>{name}</span>;
}

export function CopyButton({
  value,
  label = 'Copy',
  icon,
}: {
  value: string;
  label?: string;
  icon?: ReactNode;
}) {
  const [state, set] = useState('');
  return (
    <button
      className="icon copy"
      aria-label={state || label}
      title={state || label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          set('Copied');
        } catch {
          set('Copy failed');
        }
        setTimeout(() => set(''), 1600);
      }}
    >
      {state === 'Copied' ? <Check size={15} /> : (icon ?? <Copy size={15} />)}
      {state && (
        <span role="status" className="toast">
          {state}
        </span>
      )}
    </button>
  );
}
export function Select({
  value,
  onChange,
  options,
  label,
  icon,
  className = '',
}: {
  value: string;
  onChange: (s: string) => void;
  options: Record<string, string>;
  label: string;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <label className={'select ' + className}>
      {icon}
      <span>{options[value] ?? value}</span>
      <ChevronDown size={14} />
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {Object.entries(options).map(([key, name]) => (
          <option key={key} value={key}>
            {name}
          </option>
        ))}
      </select>
    </label>
  );
}

export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <div className="dialogBody">
        <div className="hrow">
          <h2>{title}</h2>
          <button className="icon" aria-label="Close" onClick={close}>
            <X />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

function lineTokens(line: string) {
  return line
    .split(/("(?:\\.|[^"\\])*"(?=:)?|\btrue\b|\bfalse\b|\bnull\b|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g)
    .map((part, i, parts) => {
      if (i % 2 === 0) return part;
      const name = part.includes('[REDACTED]')
        ? 'mask'
        : parts[i + 1]?.startsWith(':')
          ? 'key'
          : part.startsWith('"')
            ? 'string'
            : 'number';
      return (
        <span className={name} key={i}>
          {part}
        </span>
      );
    });
}
export function Code({ data, title, raw = false }: { data: Json; title?: string; raw?: boolean }) {
  const str = raw ? String(data) : JSON.stringify(data, null, 2);
  return (
    <div className="codeBox">
      {title && <div className="codeTitle">{title}</div>}
      <CopyButton value={str} label="Copy content" />
      <pre>
        {str.split('\n').map((line, i) => (
          <div key={i}>
            <span className="lineNo">{i + 1}</span>
            <code>{raw ? line : lineTokens(line)}</code>
          </div>
        ))}
      </pre>
    </div>
  );
}
export function Body({ value, title }: { value: Snapshot; title?: string }) {
  if (value.omitted) return <p className="note">Body omitted ({value.omitted}).</p>;
  if (value.body === null && !value.jsonNull) return <p className="note">No body recorded.</p>;
  return <Code title={title} data={value.body} />;
}
