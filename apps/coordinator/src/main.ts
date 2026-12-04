import { moderationSettings } from '@live-chat/configuration';
import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { openControl, readControlSettings, startCoordinator } from '@live-chat/nats-client/control';
import { startOutcomeTotals } from '@live-chat/nats-client/outcome-totals';
import pino from 'pino';
import { z } from 'zod';
import { startOperations } from './operations.ts';

const config = readBusConfig();
const settings = readControlSettings();
const moderation = z.object(moderationSettings).parse(process.env);
const bus = await connectBus(config);
const logger = pino({ name: 'chat-coordinator' });
try {
  const control = await openControl(bus, config.NATS_REPLICAS, settings);
  const coordinator = startCoordinator(control, config.CHAT_PARTITIONS, settings, (error) =>
    logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'Could not reconcile worker placement'));
  try {
    const totals = await startOutcomeTotals(bus, config.NATS_REPLICAS, (error) =>
      logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'Could not update channel totals'));
    try {
      const operations = await startOperations(bus, control, settings, {
        action: moderation.MODERATION_ACTION, phrases: moderation.MODERATION_PHRASES,
      }, (error) => logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'Could not sample operations'), process.env, totals.get);
      try {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
          process.once(signal, () => { void coordinator.stop(); });
        }
        logger.info({ partitions: config.CHAT_PARTITIONS, address: operations.address }, 'Worker coordinator started');
        await Promise.race([coordinator.done, totals.done]);
      } finally {
        await operations.stop();
      }
    } finally {
      await totals.stop();
    }
  } finally {
    await coordinator.stop();
  }
} finally {
  await bus.connection.close();
}
