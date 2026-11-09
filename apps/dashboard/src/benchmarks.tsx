import { Activity, CheckCircle2, Gauge, Users } from 'lucide-react';
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import artifact from '../../../benchmarks/results/live-chat.json';
import finalRun from '../../../benchmarks/results/final-websocket.json';
import moderation from '../../../benchmarks/results/moderation.json';
import { chartStyle, colors, number, PageHeader, Panel, size, Stat } from './ui.tsx';

const largestFinalRun = finalRun.results[0]!;
const baselines = [
  ...artifact.results.filter((result) => result.scenario === 'load' && result.connections.joined < largestFinalRun.connections.joined),
  ...finalRun.results,
];
const highest = baselines.reduce((best, sample) => sample.connections.joined > best.connections.joined ? sample : best, baselines[0]!);
const curve = baselines.map(({ connections, delivery }) => ({
  viewers: connections.joined, p50: delivery.latencyMs?.p50,
  p95: delivery.latencyMs?.p95, p99: delivery.latencyMs?.p99,
}));
const scenarios = { rebalance: 'Add one broker and worker', failure: 'Kill a worker', broker: 'Kill the JetStream leader' };

export default function Benchmarks() {
  return <>
    <PageHeader title="Load Testing" description="Recorded connection, delivery latency, and failure recovery experiments." />
    <div className="stack">
      <div className="stat-grid">
        <Stat icon={Users} label="Largest verified run" value={number(highest.connections.joined)} detail="Concurrent connected viewers" />
        <Stat icon={Gauge} label="Send-to-viewer p99" value={number(highest.delivery.latencyMs?.p99, 2) + ' ms'} detail={`At ${number(highest.connections.joined)} connected viewers`} />
        <Stat icon={Activity} label="Unique deliveries per second" value={number(highest.delivery.uniqueViewerDeliveriesPerSecond)} detail={`${number(highest.delivery.inputPerSecond)} input messages per second`} />
        <Stat icon={CheckCircle2} label="Missing viewer deliveries" value={number(highest.delivery.missing)} detail={`Out of ${number(highest.delivery.expected)} expected in the largest run`} />
      </div>
      <Panel title="Latency across concurrent connections" detail={`End-to-end viewer latency on ${highest.environment.cpu.trim()} with Node.js ${highest.environment.node}`}>
        <div className="chart">
          <ResponsiveContainer width="100%" height="100%" minWidth={0}>
            <LineChart data={curve} margin={{ top: 8, right: 24, bottom: 8, left: 2 }} accessibilityLayer>
              <CartesianGrid vertical={false} stroke={colors.grid} strokeDasharray="3 4" />
              <XAxis dataKey="viewers" tickFormatter={(value: number) => number(value)} tick={{ fill: colors.tick, fontSize: 11 }} axisLine={false} tickLine={false} />
              <YAxis unit=" ms" tick={{ fill: colors.tick, fontSize: 11 }} axisLine={false} tickLine={false} />
              <Tooltip contentStyle={chartStyle} labelFormatter={(value) => typeof value === 'number' ? number(value) + ' viewers' : value} />
              <Line name="p50" dataKey="p50" stroke={colors.blue} type="monotone" strokeWidth={2} unit=" ms" isAnimationActive={false} />
              <Line name="p95" dataKey="p95" stroke={colors.violet} type="monotone" strokeWidth={2} unit=" ms" isAnimationActive={false} />
              <Line name="p99" dataKey="p99" stroke={colors.mint} type="monotone" strokeWidth={2.6} unit=" ms" isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="chart-legend"><span><i style={{ background: colors.blue }} />p50</span><span><i style={{ background: colors.violet }} />p95</span><span><i style={{ background: colors.mint }} />p99</span></div>
      </Panel>
      <Panel title="WebSocket sweep" detail="Aggregated gateway RSS and CPU across each run’s scrape window">
        <div className="table-scroll"><table>
          <thead><tr><th>Viewers</th><th>Run</th><th>Rooms</th><th>Sent/s</th><th>Deliveries</th><th>Missing</th><th>p99</th><th>Gateway RSS</th><th>Gateway CPU</th></tr></thead>
          <tbody>{baselines.map((benchmark) => <tr key={benchmark.recordedAt}>
            <td className="mono">{number(benchmark.connections.joined)}</td><td>{number(benchmark.workload.duration)} s</td>
            <td>{number(benchmark.workload.channels)}</td><td>{number(benchmark.delivery.inputPerSecond)}</td>
            <td>{number(benchmark.delivery.received)}</td><td>{number(benchmark.delivery.missing)}</td>
            <td>{number(benchmark.delivery.latencyMs?.p99, 2)} ms</td><td>{size(benchmark.gateways.peakAggregateRssBytes)}</td>
            <td>{number(benchmark.gateways.observedCpuSeconds, 2)} s</td>
          </tr>)}</tbody>
        </table></div>
      </Panel>
      <Panel title="Scaling and failure recovery" detail="Expected deliveries are counted for persisted, acknowledged sends">
        <div className="table-scroll"><table>
          <thead><tr><th>Experiment</th><th>Viewers</th><th>Convergence</th><th>Moved partitions</th><th>Reconnected</th><th>Unconfirmed sends</th><th>Skipped sends</th><th>Missing deliveries</th></tr></thead>
          <tbody>{artifact.results.filter(({ scenario }) => scenario !== 'load').map((run) => {
            const event = run.changes[0];
            const time = event && ('durationMs' in event ? event.durationMs :
              'ownershipRecoveryMs' in event ? event.ownershipRecoveryMs : event.leaderRecoveryMs);
            return <tr key={run.recordedAt}>
              <td>{scenarios[run.scenario as keyof typeof scenarios] ?? run.scenario}{'deployment' in run ? ` (${run.deployment.ackWaitMs / 1000}s ACK wait)` : ''}</td>
              <td>{number(run.connections.joined)} / {number(run.connections.requested)}</td>
              <td>{time === undefined ? '—' : number(time / 1000, 2) + ' s'}</td>
              <td>{number(event && 'movedPartitions' in event ? event.movedPartitions : null)}</td>
              <td>{number(run.connections.reconnected)}</td><td>{number(run.delivery.unconfirmed)}</td>
              <td>{number(run.skipped)}</td><td>{number(run.delivery.missing)}</td>
            </tr>;
          })}</tbody>
        </table></div>
      </Panel>
      <div className="split">
        <Panel title="Moderation benchmark" detail="Isolated phrase matching at 128 UTF-16 code units and 50,000 phrases">
          <div className="row-list">
            {moderation.results.filter(({ size, length }) => size === 50000 && length === 128).map((row) => <div key={row.name} className="data-row">
              <span>{row.name}</span><span className="mono">{number(row.messagesPerSecond)} messages/s</span>
            </div>)}
          </div>
        </Panel>
        <Panel title="Reproduce this workload" detail="Start the local broker cluster before running the benchmark lab.">
          <pre className="code-block">pnpm benchmark:lab --clients 10000 --channels 100 --publishers 100 --messages-per-second 100 --duration 20 --ramp-up 25 --settle-seconds 15</pre>
        </Panel>
      </div>
    </div>
  </>;
}
