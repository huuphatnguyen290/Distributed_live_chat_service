import { setTimeout as sleep } from 'node:timers/promises';
import type { ModerationAction } from '@live-chat/aho-corasick';
import type { Bus } from '@live-chat/nats-client';
import type { Control, ControlSettings, Plan } from '@live-chat/nats-client/control';
import { readOwner, setOwner } from '@live-chat/nats-client/ownership';
import pino from 'pino';
import type { WorkerMetrics } from './metrics.ts';
import { createPartitionProcessor } from './worker.ts';

type Processor = Awaited<ReturnType<ReturnType<typeof createPartitionProcessor>>>;
type Slot = { processor: Processor; fence: number; version: number; acquired: number; ended: boolean };
const refreshAfterMs = 12 * 60 * 60 * 1000;

export async function startManagedWorker(
  bus: Bus, control: Control, id: string, phrases: string[], action: ModerationAction, settings: ControlSettings,
  metrics?: WorkerMetrics,
  moderateChannel?: Parameters<typeof createPartitionProcessor>[4],
) {
  const registration = control.newRegistration(id, bus.partitions);
  await registration.renew();
  let lastRenewed = performance.now();
  const logger = pino({ name: 'chat-worker' }).child({ workerId: id });
  const abort = new AbortController();
  const start = createPartitionProcessor(bus, phrases, action, metrics, moderateChannel);
  const active = new Map<number, Slot>();
  let plan: Plan | undefined;

  async function release(partition: number, slot: Slot, version: number) {
    await slot.processor.stop().catch(() => {});
    await setOwner(bus, partition, slot.fence, { owner: null, version: Math.max(slot.version, version) });
    active.delete(partition);
  }

  async function claim(partition: number, version: number, members: Set<string>) {
    const current = await readOwner(bus, partition);
    if ((current?.record.version ?? 0) > version) return;
    const owner = current?.record.owner;
    // A live owner drains and releases first. Expired owners can be fenced immediately.
    if (owner && owner !== registration.token && members.has(owner)) return;
    const fence = await setOwner(bus, partition, current?.sequence ?? 0, { owner: registration.token, version });
    if (!fence) return;
    try {
      const processor = await start(partition, fence);
      const slot = { processor, fence, version, acquired: performance.now(), ended: false };
      active.set(partition, slot);
      const ended = () => { slot.ended = true; };
      void processor.done.then(ended, ended);
    } catch (error) {
      await setOwner(bus, partition, fence, { owner: null, version }).catch(() => {});
      throw error;
    }
  }

  const heartbeats = (async () => {
    while (!abort.signal.aborted) {
      await sleep(settings.heartbeatMs, undefined, { signal: abort.signal }).catch(() => {});
      if (abort.signal.aborted) break;
      try {
        await registration.renew();
        lastRenewed = performance.now();
      } catch {
        logger.warn('Could not renew worker registration');
      }
    }
  })();

  const ownership = (async () => {
    while (!abort.signal.aborted) {
      try {
        const next = await control.readPlan();
        if (next && (!plan || next.version >= plan.version)) plan = next;
        if (plan) {
          if (plan.assignments.length !== bus.partitions) throw new Error('Logical partition count does not match the coordinator');
          const { assignments, version, members } = plan;
          const assigned = new Set(assignments.flatMap((token, partition) => token === registration.token ? [partition] : []));
          await Promise.allSettled([...active].filter(([partition, slot]) =>
            !assigned.has(partition) || slot.ended || performance.now() - slot.acquired >= refreshAfterMs,
          ).map(([partition, slot]) => release(partition, slot, version)));

          const live = new Set(members);
          const unclaimed = [...assigned].filter((partition) => !active.has(partition));
          for (let index = 0; index < unclaimed.length && !abort.signal.aborted; index += 8) {
            await Promise.all(unclaimed.slice(index, index + 8).map((partition) =>
              claim(partition, version, live).catch(() => logger.warn({ partition }, 'Could not claim partition')),
            ));
          }
        }
      } catch {
        logger.warn('Could not reconcile worker ownership');
      }
      await sleep(settings.reconcileMs, undefined, { signal: abort.signal }).catch(() => {});
    }
  })();

  const done = Promise.all([heartbeats, ownership]).then(async () => {
    await Promise.allSettled([...active].map(([partition, slot]) => release(partition, slot, plan?.version ?? 0)));
    await registration.close().catch(() => logger.warn('Registration will expire after shutdown'));
  });
  return {
    token: registration.token,
    done,
    ready: () => !abort.signal.aborted && performance.now() - lastRenewed < settings.leaseMs,
    stop() { abort.abort(); return done; },
  };
}
