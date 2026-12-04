import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { connectBus, provision, readBusConfig } from './index.ts';
import { publishOutcome, readOwner, setOwner } from './ownership.ts';

it.runIf(process.env.RUN_NATS_TESTS === '1')('fences writes from a transferred partition and keeps one outcome', async () => {
  const config = readBusConfig({ ...process.env, NATS_NAMESPACE: 'fence_' + randomUUID().slice(0, 8) });
  const bus = await connectBus(config);
  try {
    await provision(bus, config);
    const partition = bus.partition('general');
    const owner = await setOwner(bus, partition, 0, { owner: 'first', version: 1 });
    const contenders = await Promise.all([
      setOwner(bus, partition, owner!, { owner: 'second', version: 2 }),
      setOwner(bus, partition, owner!, { owner: 'third', version: 2 }),
    ]);
    expect(contenders.filter(Boolean)).toHaveLength(1);
    const current = await readOwner(bus, partition);
    expect(current?.record.version).toBe(2);
    const outcome = {
      messageId: randomUUID(), requestId: 'request-1', userId: 'sender', username: 'Sender',
      channelId: 'general', timestamp: Date.now(), content: 'hello', status: 'accepted' as const,
    };
    expect(await publishOutcome(bus, partition, outcome, owner)).toBe('fenced');
    expect(await publishOutcome(bus, partition, outcome, current?.sequence)).toBe('persisted');
    expect(await publishOutcome(bus, partition, outcome, current?.sequence)).toBe('persisted');
    const info = await bus.manager.streams.info(bus.outcomes, { subjects_filter: bus.outcomeSubject('general') });
    expect(info.state.subjects).toEqual({ [bus.outcomeSubject('general', outcome.messageId)]: 1 });
  } finally {
    for (const stream of [bus.ingress, bus.outcomes, bus.deadLetters]) {
      await bus.manager.streams.delete(stream).catch(() => false);
    }
    await bus.connection.close();
  }
});
