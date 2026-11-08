import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { connectBus, provision, readBusConfig } from './index.ts';
import { publishOutcome } from './ownership.ts';
import { startOutcomeTotals } from './outcome-totals.ts';

it.runIf(process.env.RUN_NATS_TESTS === '1')('counts durable decisions once and continues after the observer restarts', async () => {
  const config = readBusConfig({ ...process.env, NATS_NAMESPACE: 'totals_' + randomUUID().slice(0, 8) });
  const bus = await connectBus(config);
  const stream = 'KV_' + bus.prefix + '_totals';
  let observer: Awaited<ReturnType<typeof startOutcomeTotals>> | undefined;
  const first = {
    messageId: randomUUID(), requestId: 'test', channelId: 'general', userId: 'test', username: 'Test',
    timestamp: Date.now(), content: 'Hello', status: 'accepted' as const,
  };
  try {
    await provision(bus, config);
    observer = await startOutcomeTotals(bus, config.NATS_REPLICAS);
    await publishOutcome(bus, bus.partition('general'), first);
    await publishOutcome(bus, bus.partition('general'), first);
    await expect.poll(() => observer!.get('general')).toMatchObject({ accepted: 1, rejected: 0 });
    await observer.stop();
    observer = undefined;
    await publishOutcome(bus, bus.partition('general'), { ...first, status: 'blocked', messageId: randomUUID() });
    observer = await startOutcomeTotals(bus, config.NATS_REPLICAS);
    await expect.poll(() => observer!.get('general')).toMatchObject({ accepted: 1, rejected: 1 });
  } finally {
    await observer?.stop();
    for (const name of [bus.ingress, bus.outcomes, bus.deadLetters, stream]) {
      await bus.manager.streams.delete(name).catch(() => false);
    }
    await bus.connection.close();
  }
}, 15000);
