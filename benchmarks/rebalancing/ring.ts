import { mkdirSync, writeFileSync } from 'node:fs';
import { HashRing, partitionFor } from '../../packages/consistent-hashing/src/index.ts';

const channels = Array.from({ length: 100000 }, (_, index) => 'channel-' + index);
const partitions = 64;
const workers = Array.from({ length: 5 }, (_, index) => 'worker-' + (index + 1));
const ring = new HashRing();
for (const worker of workers.slice(0, 4)) ring.addNode(worker);
const owners = channels.map((channel) => ring.getNode(channel));
const partitionOwners = channels.map((channel) => ring.getNode('partition-' + partitionFor(channel, partitions)));
ring.addNode(workers[4]!);

function measure(before: string[], after: string[]) {
  const moved = before.filter((owner, i) => owner !== after[i]).length;
  function distribution(values: string[]) {
    const counts: Record<string, number> = {};
    for (const node of values) counts[node] = (counts[node] ?? 0) + 1;
    return counts;
  }
  return { moved, percent: moved / channels.length * 100, before: distribution(before), after: distribution(after) };
}

const results = {
  channelCount: channels.length,
  virtualNodesPerWorker: 128,
  partitions,
  directRing: measure(owners, channels.map((channel) => ring.getNode(channel))),
  fixedPartitions: measure(partitionOwners, channels.map((channel) => ring.getNode('partition-' + partitionFor(channel, partitions)))),
  modulo: measure(
    channels.map((channel) => workers[partitionFor(channel, 4)]!),
    channels.map((channel) => workers[partitionFor(channel, 5)]!),
  ),
};
const output = new URL('../results/hash-distribution.json', import.meta.url);
mkdirSync(new URL('.', output), { recursive: true });
writeFileSync(output, JSON.stringify(results, null, 2) + '\n');
console.table({
  directRing: { movedPercent: results.directRing.percent },
  fixedPartitions: { movedPercent: results.fixedPartitions.percent },
  modulo: { movedPercent: results.modulo.percent },
});
