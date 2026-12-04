import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import type { runLoad } from './load.ts';

type Report = Awaited<ReturnType<typeof runLoad>> & {
  scenario: string;
  changes: Array<Record<string, number | string | boolean>>;
  gatewaySamples: Array<{ elapsedMs: number; gateways: Record<string, number>[] }>;
};

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { output: { type: 'string', default: 'benchmarks/results/live-chat.json' } },
});
if (!positionals.length) throw new Error('Provide at least one benchmark report to summarize');

const reports = positionals.map((path) => JSON.parse(readFileSync(path, 'utf8')) as Report);
const results = reports.map(({ gatewaySamples, ...report }) => {
  const rows = gatewaySamples.map(({ gateways }) => ({
    rss: gateways.reduce((sum, gateway) => sum + gateway.process_resident_memory_bytes!, 0),
    cpu: gateways.reduce((sum, gateway) => sum + gateway.process_cpu_seconds_total!, 0),
    sockets: gateways.reduce((sum, gateway) => sum + gateway.chat_websocket_connections!, 0),
  }));
  return {
    ...report,
    gateways: {
      samples: rows.length,
      peakAggregateRssBytes: Math.max(0, ...rows.map(({ rss }) => rss)),
      peakConcurrentConnections: Math.max(0, ...rows.map(({ sockets }) => sockets)),
      observedCpuSeconds: rows.length ? rows.at(-1)!.cpu - rows[0]!.cpu : null,
    },
  };
});

mkdirSync(dirname(values.output!), { recursive: true });
writeFileSync(values.output!, JSON.stringify({ results }, null, 2) + '\n');
console.table(results.map(({ scenario, connections, delivery, gateways }) => ({
  scenario, joined: connections.joined, persisted: delivery.acknowledged, expected: delivery.expected,
  received: delivery.received, missing: delivery.missing,
  p99Ms: delivery.latencyMs?.p99.toFixed(2),
  peakGatewayMiB: (gateways.peakAggregateRssBytes / (1024 * 1024)).toFixed(1),
})));
