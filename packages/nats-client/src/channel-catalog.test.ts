import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  ChannelConflictError, ChannelNotFoundError, channelPolicyInputSchema, channelPolicySchema, openChannelCatalog,
} from './channel-catalog.ts';
import { connectBus, readBusConfig } from './index.ts';

const sample = {
  id: 'build-room',
  name: 'Build Room',
  rateLimit: { rate: 8, burst: 12 },
  moderation: { action: 'replace' as const, phrases: ['spoiler'] },
};

it('validates active channel policies and rejects payloads too large for the broker', () => {
  expect(channelPolicySchema.parse({ ...sample, createdAt: 1770000000000 })).toMatchObject(sample);
  expect(channelPolicyInputSchema.safeParse({ ...sample, id: 'catalog.>' }).success).toBe(false);
  expect(channelPolicyInputSchema.safeParse({ ...sample, rateLimit: { rate: -1, burst: 12 } }).success).toBe(false);
  expect(channelPolicyInputSchema.safeParse({ ...sample, moderation: { action: 'flag', phrases: [' '] } }).success).toBe(false);
  expect(channelPolicyInputSchema.safeParse({
    ...sample,
    moderation: { action: 'replace', phrases: Array.from({ length: 40 }, () => 'あ'.repeat(150)) },
  }).success).toBe(false);
});

it.runIf(process.env.RUN_NATS_TESTS === '1')('converges concurrent seeds, applies CAS, and retains channel tombstones', async () => {
  const config = readBusConfig({ ...process.env, NATS_NAMESPACE: 'catalog_' + randomUUID().slice(0, 8) });
  const bus = await connectBus(config);
  try {
    const [first, second] = await Promise.all([
      openChannelCatalog(bus, config.NATS_REPLICAS),
      openChannelCatalog(bus, config.NATS_REPLICAS),
    ]);
    await Promise.all([first.seed(['general']), second.seed(['general'])]);
    const original = await first.get('general');
    expect(original?.policy).toMatchObject({ id: 'general', name: 'general' });

    const update = { ...sample, id: 'general' };
    const [one, two] = await Promise.allSettled([
      first.update('general', original!.revision, update),
      second.update('general', original!.revision, { ...update, name: 'Other name' }),
    ]);
    const updates = [one, two];
    expect(updates.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(updates.find((result) => result.status === 'rejected')?.reason).toBeInstanceOf(ChannelConflictError);
    const updated = (await first.get('general'))!;
    expect(updated.policy.createdAt).toBe(original!.policy.createdAt);

    const watcher = await second.watch();
    try {
      const changes = watcher.entries[Symbol.asyncIterator]();
      expect((await changes.next()).value).toEqual({ id: 'general', ...updated });
      await first.delete('general', updated.revision);
      expect((await changes.next()).value).toMatchObject({ id: 'general', policy: null });
    } finally {
      watcher.stop();
    }
    await second.seed(['general']);
    const reopened = await openChannelCatalog(bus, config.NATS_REPLICAS);
    expect(await reopened.list()).toEqual([]);
    expect(await reopened.get('general')).toBeUndefined();
    await expect(reopened.create(update)).rejects.toBeInstanceOf(ChannelConflictError);
    await expect(reopened.delete('general', updated.revision)).rejects.toBeInstanceOf(ChannelNotFoundError);
    expect(await reopened.create(sample)).toMatchObject({ policy: sample });
  } finally {
    await bus.manager.streams.delete('KV_' + bus.prefix + '_channels').catch(() => false);
    await bus.connection.close();
  }
}, 15000);
