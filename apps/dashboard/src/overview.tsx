import { Activity, ArrowDownRight, ArrowUpRight, Cpu, Database, Gauge, Radio, ShieldCheck } from 'lucide-react';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { Telemetry } from './telemetry.ts';
import { deliveryRate, moderationRate, sumReported } from './telemetry.ts';
import { chartStyle, clock, colors, Empty, number, PageHeader, Panel, size, Stat } from './ui.tsx';

export default function OverviewPage({ telemetry }: { telemetry: Telemetry }) {
  const { latest, readings } = telemetry;
  const before = readings.at(-2);
  const gateways = latest?.gateways.filter(({ up }) => up) ?? [];
  const workers = latest?.workers.filter(({ up }) => up) ?? [];
  const latency = gateways.flatMap(({ p99Ms }) => p99Ms === null || p99Ms === undefined ? [] : [p99Ms]);
  const rates = readings.slice(1).map((sample, index) => ({
    time: clock(sample.sampledAt),
    inbound: deliveryRate(readings[index], sample, 'ingress'),
    outbound: deliveryRate(readings[index], sample, 'deliveries'),
  }));
  const cpu = deliveryRate(before, latest, 'cpuSeconds');
  const activeBrokers = latest?.brokers.filter(({ up }) => up).length;
  const recent = rates.at(-1);
  return <>
    <PageHeader title="System Overview" description="Traffic, connected viewers, and health across the live chat deployment.">
      {latest && <span className="meta">Sampled {clock(latest.sampledAt)}</span>}
    </PageHeader>
    <div className="stack">
      <div className="stat-grid">
        <Stat icon={Radio} label="Connected viewers" value={number(sumReported(gateways.map(({ connections }) => connections)))} detail="Across reporting gateways" />
        <Stat icon={ArrowDownRight} label="Incoming messages" value={number(recent?.inbound, 1)} detail="Messages per second" />
        <Stat icon={ArrowUpRight} label="Outgoing deliveries" value={number(recent?.outbound, 1)} detail="Viewer deliveries per second" />
        <Stat icon={Gauge} label="Gateway p99 latency" value={latency.length ? number(Math.max(...latency), 1) + ' ms' : '—'} detail="Highest reported gateway p99" />
      </div>
      <div className="split">
        <Panel title="Traffic history" detail="Observed messages and viewer deliveries per second during this session">
          {rates.length < 2 ? <Empty>Waiting for consecutive gateway samples.</Empty> : <>
            <div className="chart">
              <ResponsiveContainer width="100%" height="100%" minWidth={0}>
                <AreaChart data={rates} margin={{ top: 12, right: 12, bottom: 0, left: -14 }} accessibilityLayer>
                  <defs>
                    <linearGradient id="outbound" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor={colors.mint} stopOpacity={0.36} /><stop offset="100%" stopColor={colors.mint} stopOpacity={0} /></linearGradient>
                    <linearGradient id="inbound" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stopColor={colors.blue} stopOpacity={0.21} /><stop offset="100%" stopColor={colors.blue} stopOpacity={0} /></linearGradient>
                  </defs>
                  <CartesianGrid vertical={false} stroke={colors.grid} strokeDasharray="3 4" />
                  <XAxis dataKey="time" tick={{ fill: colors.tick, fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={28} />
                  <YAxis allowDecimals tick={{ fill: colors.tick, fontSize: 11 }} axisLine={false} tickLine={false} />
                  <Tooltip contentStyle={chartStyle} />
                  <Area type="monotone" dataKey="outbound" name="Viewer deliveries" stroke={colors.mint} strokeWidth={2} fill="url(#outbound)" isAnimationActive={false} />
                  <Area type="monotone" dataKey="inbound" name="Incoming messages" stroke={colors.blue} strokeWidth={2} fill="url(#inbound)" isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
            <div className="chart-legend"><span><i style={{ background: colors.mint }} />Viewer deliveries</span><span><i style={{ background: colors.blue }} />Incoming messages</span></div>
          </>}
        </Panel>
        <Panel title="Infrastructure" detail="Current status and process usage">
          <div className="row-list">
            <div className="data-row"><span><Database size={15} className="mr-2 inline text-muted" />NATS brokers</span><span className="mono">{latest ? `${activeBrokers} / ${latest.brokers.length}` : '—'}</span></div>
            <div className="data-row"><span><Radio size={15} className="mr-2 inline text-muted" />Gateways</span><span className="mono">{latest ? `${gateways.length} / ${latest.gateways.length}` : '—'}</span></div>
            <div className="data-row"><span><Activity size={15} className="mr-2 inline text-muted" />Registered workers</span><span className="mono">{latest ? number(workers.length) : '—'}</span></div>
            <div className="data-row"><span><Cpu size={15} className="mr-2 inline text-muted" />Gateway CPU</span><span className="mono">{cpu === null ? '—' : number(cpu, 2) + ' cores'}</span></div>
            <div className="data-row"><span><Gauge size={15} className="mr-2 inline text-muted" />Gateway memory</span><span className="mono">{size(sumReported(gateways.map(({ rssBytes }) => rssBytes)))}</span></div>
            <div className="data-row"><span><ShieldCheck size={15} className="mr-2 inline text-muted" />Moderation throughput</span><span className="mono">{number(moderationRate(before, latest, 'moderationCount'), 1)} /s</span></div>
          </div>
        </Panel>
      </div>
      <Panel title="Gateway traffic" detail="Process counters since startup. Missing end-to-end deliveries are measured by the load generator.">
        {latest?.gateways.length ? <div className="table-scroll"><table>
          <thead><tr><th>Gateway</th><th>Status</th><th>Viewers</th><th>Persisted</th><th>Deliveries</th><th>Slow clients closed</th><th>Buffered</th></tr></thead>
          <tbody>{latest.gateways.map((gateway) => <tr key={gateway.id}>
            <td>{gateway.id}</td><td><span className={gateway.up ? 'badge positive' : 'badge negative'}>{gateway.up ? 'Available' : 'Unavailable'}</span></td>
            <td className="mono">{number(gateway.up ? gateway.connections : null)}</td>
            <td className="mono">{number(gateway.up ? gateway.persisted : null)}</td>
            <td className="mono">{number(gateway.up ? gateway.deliveries : null)}</td>
            <td className="mono">{number(gateway.up ? gateway.slow : null)}</td>
            <td className="mono">{gateway.up ? number(gateway.bufferedBytes) + ' B' : '—'}</td>
          </tr>)}</tbody>
        </table></div> : <Empty>Gateway counters will appear once the deployment reports metrics.</Empty>}
      </Panel>
    </div>
  </>;
}
