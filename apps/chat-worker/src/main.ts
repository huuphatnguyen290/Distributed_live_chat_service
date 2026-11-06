import { moderationSettings } from '@live-chat/configuration';
import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { openControl, readControlSettings, workerIdSchema } from '@live-chat/nats-client/control';
import { z } from 'zod';
import { startManagedWorker } from './managed.ts';
import { createWorkerMetrics, startWorkerMetricsServer } from './metrics.ts';

const workerId = workerIdSchema.parse(process.env.WORKER_ID ?? 'worker-1');
const config = readBusConfig();
const settings = readControlSettings();
const moderation = z.object(moderationSettings).parse(process.env);
const metricsPort = z.coerce.number().int().min(0).max(65535).optional().parse(process.env.WORKER_METRICS_PORT);
const metrics = metricsPort ? createWorkerMetrics() : undefined;
const bus = await connectBus(config);

try {
  const control = await openControl(bus, config.NATS_REPLICAS, settings);
  const worker = await startManagedWorker(bus, control, workerId, moderation.MODERATION_PHRASES, moderation.MODERATION_ACTION, settings, metrics);
  try {
    const server = metrics && metricsPort
      ? await startWorkerMetricsServer(process.env.WORKER_METRICS_HOST ?? '127.0.0.1', metricsPort, { id: workerId, token: worker.token }, metrics, worker.ready)
      : undefined;
    try {
      console.log(workerId + ' registered as ' + worker.token);
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => {
          void worker.stop().catch(() => { process.exitCode = 1; });
        });
      }
      await worker.done;
    } finally {
      await server?.[Symbol.asyncDispose]();
    }
  } finally {
    await worker.stop();
  }
} finally {
  await bus.connection.close();
}
