import { Box, Database, GitFork, Workflow } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { Overview } from './telemetry.ts';
import { clock, colors, Empty, number, PageHeader, Panel, Stat } from './ui.tsx';

const palette = [colors.mint, colors.blue, colors.violet, colors.amber, '#ee97c4', '#69dcdb', '#f4a17a', '#9baeff'];
const TAU = 2 * Math.PI;

function BrokerMap({ brokers }: { brokers: Overview['brokers'] }) {
  if (!brokers.length) return <Empty>Waiting for NATS route and health data.</Empty>;
  const nodes = brokers.map((broker, index) => {
    const angle = TAU * index / brokers.length - Math.PI / 2;
    return { ...broker, x: 200 + 99 * Math.cos(angle), y: 125 + 77 * Math.sin(angle) };
  });
  const routes = new Set<string>();
  for (const node of nodes) for (const peer of node.peers) routes.add([node.id, peer].sort().join('|'));
  return <svg viewBox="0 0 400 250" className="broker-map" aria-label={`NATS route mesh with ${nodes.filter((node) => node.up).length} available brokers`} role="img">
    {Array.from(routes, (edge) => {
      const [from, to] = edge.split('|').map((id) => nodes.find((node) => node.id === id));
      return from && to ? <line key={edge} x1={from.x} y1={from.y} x2={to.x} y2={to.y} stroke="#4c626e" strokeWidth="1.5" /> : null;
    })}
    {nodes.map((node) => {
      const leader = node.leader === node.id;
      return <g key={node.id} transform={`translate(${node.x} ${node.y})`}>
        <rect x="-41" y="-21" width="82" height="42" rx="8" fill={node.up ? '#23362c' : '#33252b'} stroke={node.up ? '#486b53' : '#784551'} />
        <text textAnchor="middle" fill={node.up ? colors.mint : '#ffa5a7'} y={leader ? '-2' : '4'} fontSize="12" fontWeight="650">{node.id}</text>
        {leader && <text textAnchor="middle" y="12" fill="#bac6bf" fontSize="9">Meta leader</text>}
      </g>;
    })}
  </svg>;
}

function Ring({ points }: { points: Overview['ring'] }) {
  const labels = useMemo(() => Array.from(new Set(points.map(({ worker }) => worker))).sort(), [points]);
  const [selected, select] = useState<string>();
  if (!points.length) return <Empty>Waiting for a published assignment ring.</Empty>;
  return <div className="ring-wrap">
    <svg viewBox="0 0 240 225" role="img" aria-label={`Consistent hash ring with ${points.length} virtual nodes`}>
      <circle cx="120" cy="110" r="86" fill="none" stroke="#35414c" strokeWidth="1.3" />
      <circle cx="120" cy="110" r="73" fill="#151a21" stroke="#2c363e" />
      {points.map(({ worker, position }, ordinal) => {
        const angle = position * TAU - Math.PI / 2;
        const active = selected === undefined || selected === worker;
        return <line key={ordinal} x1={120 + 82 * Math.cos(angle)} y1={110 + 82 * Math.sin(angle)}
          x2={120 + 91 * Math.cos(angle)} y2={110 + 91 * Math.sin(angle)} stroke={palette[labels.indexOf(worker) % palette.length]}
          strokeWidth={active ? 1.6 : 0.8} opacity={active ? 0.95 : 0.15} />;
      })}
      <text x="120" y="108" textAnchor="middle" fill="#eff3f7" fontSize="23" fontWeight="650" className="mono">
        {number(selected ? points.filter(({ worker }) => worker === selected).length : points.length)}
      </text>
      <text x="120" y="128" textAnchor="middle" fill="#a6b3be" fontSize="11">virtual nodes</text>
    </svg>
    <div className="chart-legend">{labels.map((worker, index) => <button key={worker} className="action ghost" type="button"
      aria-pressed={selected === worker} onClick={() => select(selected === worker ? undefined : worker)}>
      <i className="status-dot" style={{ color: palette[index % palette.length] }} />{worker}
    </button>)}</div>
  </div>;
}

export default function ClusterPage({ latest }: { latest: Overview | undefined }) {
  const hasLag = latest?.partitions.some((partition) => partition.lag !== null && partition.lag !== undefined);
  const lag = hasLag ? latest?.partitions.reduce((sum, partition) => sum + (partition.lag ?? 0), 0) : null;
  const brokerCount = latest?.brokers.filter(({ up }) => up).length;
  const workerCount = latest?.workers.filter(({ up }) => up).length;
  const activeChanges = latest?.partitions.filter(({ worker, desired }) => worker !== desired).length;
  return <>
    <PageHeader title="Distributed Cluster" description="Broker routes, live worker placement, and JetStream partition ownership.">
      {latest?.placementVersion !== null && latest?.placementVersion !== undefined && <span className="connection-pill positive">Placement v{latest.placementVersion}</span>}
    </PageHeader>
    <div className="stack">
      <div className="stat-grid">
        <Stat label="Available brokers" icon={Database} value={number(brokerCount)} detail="Reported by NATS" />
        <Stat label="Active workers" icon={Box} value={number(workerCount)} detail="Registered heartbeat leases" />
        <Stat label="Partitions moving" icon={GitFork} value={number(activeChanges)} detail="Owner differs from desired placement" />
        <Stat label="Reported consumer lag" icon={Workflow} value={number(lag)} detail="Pending deliveries on sampled partitions" />
      </div>
      <div className="split">
        <Panel title="NATS route mesh" detail="Links are current broker-to-broker routes"><BrokerMap brokers={latest?.brokers ?? []} /></Panel>
        <Panel title="Consistent hash ring" detail="Select a worker to inspect its virtual nodes"><Ring points={latest?.ring ?? []} /></Panel>
      </div>
      <div className="split">
        <Panel title="Partition placement" detail="Desired assignments and fences confirmed by JetStream">
          {latest?.partitions.length ? <div className="partition-wrap"><table>
            <thead><tr><th>Partition</th><th>Owner</th><th>Desired</th><th>Lag</th></tr></thead>
            <tbody>{latest.partitions.map((partition) => <tr key={partition.id}>
              <td className="mono">{partition.id}</td><td>{partition.worker ?? 'Unassigned'}</td>
              <td>{partition.desired ?? 'Unassigned'} {partition.worker !== partition.desired && <span className="badge warning ml-1">Moving</span>}</td>
              <td className="mono">{number(partition.lag)}</td>
            </tr>)}</tbody>
          </table></div> : <Empty>Partition owners will appear after the coordinator publishes a plan.</Empty>}
        </Panel>
        <Panel title="Workers" detail="Observed ownership compared with the desired plan">
          {latest?.workers.length ? <div className="row-list">{latest.workers.map((worker) => <div className="data-row" key={worker.token}>
            <div><strong>{worker.id}</strong><small>{worker.partitions} owned / {worker.desired} desired</small></div>
            <span className={worker.up ? 'badge positive' : 'badge negative'}>{worker.up ? 'Registered' : 'Unavailable'}</span>
          </div>)}</div> : <Empty>No worker registrations reported.</Empty>}
        </Panel>
      </div>
      <div className="split">
        <Panel title="Channel assignments" detail="Logical partitions stay stable as workers join or leave">
          {latest?.channels.length ? <div className="partition-wrap"><table>
            <thead><tr><th>Channel</th><th>Viewers</th><th>Partition</th><th>Worker</th><th>Accepted</th><th>Blocked</th></tr></thead>
            <tbody>{latest.channels.map((channel) => <tr key={channel.id}>
              <td>{channel.name}</td><td className="mono">{number(channel.viewers)}</td>
              <td className="mono">{number(channel.partition)}</td><td>{channel.worker ?? '—'}</td>
              <td className="mono">{number(channel.accepted)}</td><td className="mono">{number(channel.rejected)}</td>
            </tr>)}</tbody>
          </table></div> : <Empty>No channels reported by the gateways.</Empty>}
        </Panel>
        <Panel title="Rebalancing activity" detail="Placement changes observed by the coordinator">
          {latest?.changes.length ? <div className="row-list">{[...latest.changes].reverse().map((change) => <div key={change.version} className="data-row">
            <div>Placement v{change.version}<small>{clock(change.time)}</small></div><span className="badge">{change.moved} reassigned</span>
          </div>)}</div> : <Empty>No recent placement changes reported.</Empty>}
        </Panel>
      </div>
    </div>
  </>;
}
