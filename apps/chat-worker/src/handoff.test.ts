import { randomUUID } from 'node:crypto';
import { connectBus, provision, readBusConfig } from '@live-chat/nats-client';
import { openControl, startCoordinator } from '@live-chat/nats-client/control';
import { readOwner } from '@live-chat/nats-client/ownership';
import { expect, it } from 'vitest';
import { startManagedWorker } from './managed.ts';

it.runIf(process.env.RUN_NATS_TESTS === '1')('drains and transfers durable partitions when workers join and leave', async () => {
  const config = readBusConfig({
    ...process.env, CHAT_PARTITIONS: '64', NATS_NAMESPACE: 'handoff_' + randomUUID().slice(0, 8),
  });
  const bus = await connectBus(config);
  const settings = { leaseMs: 3000, heartbeatMs: 600, reconcileMs: 100, virtualNodes: 128 };
  const control = await openControl(bus, config.NATS_REPLICAS, settings);
  const workerIds = ['worker-1', 'worker-2', 'worker-3', 'worker-4'];
  const workers = new Map<string, Awaited<ReturnType<typeof startManagedWorker>>>();
  await provision(bus, config);
  const coordinator = startCoordinator(control, config.CHAT_PARTITIONS, settings);
  const incompatible = control.newRegistration('worker-incompatible', 32);

  async function serving(expected: number) {
    await expect.poll(async () => {
      const plan = await control.readPlan();
      if (!plan || plan.members.length !== expected) return false;
      const owners = await Promise.all(plan.assignments.map(async (assignment, partition) =>
        (await readOwner(bus, partition))?.record.owner === assignment));
      return owners.every(Boolean);
    }, { timeout: 12000, interval: 100 }).toBe(true);
    return (await control.readPlan())!;
  }

  try {
    for (const id of workerIds) workers.set(id, await startManagedWorker(bus, control, id, [], 'block', settings));
    await incompatible.renew();
    const initial = await serving(4);
    expect(initial.members).not.toContain(incompatible.token);
    workers.set('worker-5', await startManagedWorker(bus, control, 'worker-5', [], 'block', settings));
    const scaled = await serving(5);
    expect(scaled.version).toBeGreaterThan(initial.version);
    expect(scaled.assignments.some((value, i) => value !== initial.assignments[i])).toBe(true);
    await workers.get('worker-5')!.stop();
    await workers.get('worker-5')!.done;
    workers.delete('worker-5');
    expect((await serving(4)).assignments).toEqual(initial.assignments);
  } finally {
    await incompatible.close().catch(() => {});
    await Promise.allSettled([...workers.values()].map((worker) => worker.stop()));
    await coordinator.stop();
    for (const stream of [bus.ingress, bus.outcomes, bus.deadLetters, ...control.streams]) {
      await bus.manager.streams.delete(stream).catch(() => false);
    }
    await bus.connection.close();
  }
}, 40000);
