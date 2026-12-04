import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { connectBus, encode, partitionConsumer, provision, readBusConfig } from '@live-chat/nats-client';
import { openControl, startCoordinator } from '@live-chat/nats-client/control';
import { readOwner, setOwner } from '@live-chat/nats-client/ownership';
import { startManagedWorker } from './managed.ts';

it.runIf(process.env.RUN_NATS_TESTS === '1')('redelivers an unacked message after the owning connection dies', async () => {
  const config = readBusConfig({
    ...process.env, CHAT_PARTITIONS: '1', CHAT_ACK_WAIT_MS: '1800',
    NATS_NAMESPACE: 'recovery_' + randomUUID().slice(0, 8),
  });
  const bus = await connectBus(config);
  const doomedBus = await connectBus(config);
  const settings = { leaseMs: 1200, heartbeatMs: 200, reconcileMs: 100, virtualNodes: 128 };
  const control = await openControl(bus, config.NATS_REPLICAS, settings);
  await provision(bus, config);
  const coordinator = startCoordinator(control, 1, settings);
  let worker: Awaited<ReturnType<typeof startManagedWorker>> | undefined;
  try {
    const failed = control.newRegistration('failed-worker', 1);
    await failed.renew();
    await expect.poll(async () => (await control.readPlan())?.assignments, { timeout: 4000 }).toEqual([failed.token]);
    const plan = (await control.readPlan())!;
    expect(await setOwner(doomedBus, 0, 0, { owner: failed.token, version: plan.version })).toBeDefined();
    const consumer = await partitionConsumer(doomedBus, 0);
    const messageId = randomUUID();
    const written = await bus.js.publish(bus.ingressSubject(0), encode({
      messageId, requestId: 'interrupted', userId: 'sender', username: 'Sender', channelId: 'general',
      content: 'Recovery test', timestamp: Date.now(),
    }));
    const inflight = await consumer.next({ expires: 1000 });
    expect(inflight?.seq).toBe(written.seq);
    expect((await bus.manager.consumers.info(bus.ingress, 'partition-0')).num_ack_pending).toBe(1);
    await doomedBus.connection.close();

    worker = await startManagedWorker(bus, control, 'healthy-worker', [], 'block', settings);
    await expect.poll(async () => (await readOwner(bus, 0))?.record.owner, { timeout: 6000 }).toBe(worker.token);
    const subject = bus.outcomeSubject('general', messageId);
    await expect.poll(async () => (await bus.manager.streams.getMessage(bus.outcomes, { last_by_subj: subject }))?.json(), {
      timeout: 7000, interval: 50,
    }).toMatchObject({ messageId, status: 'accepted', content: 'Recovery test' });
    await expect.poll(async () => (await bus.manager.streams.info(bus.ingress)).state.messages, { timeout: 4000 }).toBe(0);
  } finally {
    await worker?.stop();
    await coordinator.stop();
    await doomedBus.connection.close();
    for (const stream of [bus.ingress, bus.outcomes, bus.deadLetters, ...control.streams]) {
      await bus.manager.streams.delete(stream).catch(() => false);
    }
    await bus.connection.close();
  }
}, 20000);
