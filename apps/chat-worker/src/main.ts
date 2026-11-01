import { moderationSettings } from '@live-chat/configuration';
import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { openControl, readControlSettings, workerIdSchema } from '@live-chat/nats-client/control';
import { z } from 'zod';
import { startManagedWorker } from './managed.ts';

const workerId = workerIdSchema.parse(process.env.WORKER_ID ?? 'worker-1');
const config = readBusConfig();
const settings = readControlSettings();
const moderation = z.object(moderationSettings).parse(process.env);
const bus = await connectBus(config);

try {
  const control = await openControl(bus, config.NATS_REPLICAS, settings);
  const worker = await startManagedWorker(bus, control, workerId, moderation.MODERATION_PHRASES, moderation.MODERATION_ACTION, settings);
  console.log(workerId + ' registered as ' + worker.token);
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void worker.stop().catch(() => { process.exitCode = 1; });
    });
  }
  await worker.done;
} finally {
  await bus.connection.close();
}
