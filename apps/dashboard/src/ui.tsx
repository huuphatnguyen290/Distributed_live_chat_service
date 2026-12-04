import type { ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';

export function PageHeader({ title, description, children }: { title: string; description: string; children?: ReactNode }) {
  return <header className="page-heading"><div><h1>{title}</h1><p>{description}</p></div>{children}</header>;
}

export function Panel({ title, detail, actions, children, className = '' }: {
  title: string; detail?: string; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  return <section className={'panel ' + className}><header className="panel-heading">
    <div><h2>{title}</h2>{detail && <p>{detail}</p>}</div>{actions}
  </header>{children}</section>;
}

export function Stat({ icon: Icon, label, value, detail }: {
  icon: LucideIcon; label: string; value: string; detail: string;
}) {
  return <section className="stat"><div className="stat-label"><Icon size={17} aria-hidden="true" />{label}</div>
    <p className="stat-value">{value}</p><p className="stat-detail">{detail}</p></section>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty-state">{children}</p>;
}

export const chartStyle = {
  backgroundColor: '#1b222b', border: '1px solid #303b47', borderRadius: '10px',
  color: '#e6ecf2', fontSize: '13px', boxShadow: '0 10px 20px #08090bcc',
};

export const colors = { mint: '#bffd94', blue: '#82acff', violet: '#b4a0f9', amber: '#ffe187', grid: '#303a45', tick: '#a0adbb' };
export const number = (value: number | null | undefined, digits = 0) =>
  value === undefined || value === null || !Number.isFinite(value) ? '—' :
    new Intl.NumberFormat(undefined, { maximumFractionDigits: digits, minimumFractionDigits: digits }).format(value);
export const size = (value: number | null | undefined) => value === null || value === undefined ? '—' : number(value / 1048576, 1) + ' MiB';
export const clock = (time: number) => new Date(time).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
