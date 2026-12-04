import { moderationSettings } from '@live-chat/configuration';
import { HashRing } from '@live-chat/consistent-hashing';
import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { z } from 'zod';
import { startWorker } from './worker.ts';

const workerId = z.string().min(1).parse(process.env.WORKER_ID ?? 'worker-1');
const workerIds = (process.env.WORKER_IDS ?? 'worker-1').split(',').map((id) => id.trim());
if (!workerIds.includes(workerId) || workerIds.includes('') || new Set(workerIds).size !== workerIds.length) {
  throw new Error('WORKER_IDS must include WORKER_ID and contain distinct worker IDs');
}
const config = readBusConfig();
const moderation = z.object(moderationSettings).parse(process.env);
const ring = new HashRing(z.coerce.number().int().min(1).max(65536).parse(process.env.WORKER_VIRTUAL_NODES ?? 128));
for (const id of workerIds) ring.addNode(id);
const partitions = Array.from({ length: config.CHAT_PARTITIONS }, (_, partition) => partition)
  .filter((partition) => ring.getNode('partition-' + partition) === workerId);
const bus = await connectBus(config);

try {
  const worker = await startWorker(bus, partitions, moderation.MODERATION_PHRASES, moderation.MODERATION_ACTION);
  console.log(workerId + ' processing ' + partitions.length + ' partitions');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void worker.stop().catch(() => { process.exitCode = 1; });
    });
  }
  await worker.done;
} finally {
  await bus.connection.close();
}
