import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { openControl, readControlSettings, startCoordinator } from '@live-chat/nats-client/control';
import pino from 'pino';

const config = readBusConfig();
const settings = readControlSettings();
const bus = await connectBus(config);
const logger = pino({ name: 'chat-coordinator' });
try {
  const control = await openControl(bus, config.NATS_REPLICAS, settings);
  const coordinator = startCoordinator(control, config.CHAT_PARTITIONS, settings, (error) =>
    logger.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'Could not reconcile worker placement'));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => { void coordinator.stop(); });
  }
  logger.info({ partitions: config.CHAT_PARTITIONS }, 'Worker coordinator started');
  await coordinator.done;
} finally {
  await bus.connection.close();
}
