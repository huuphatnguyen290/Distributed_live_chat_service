import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { HashRing } from '@live-chat/consistent-hashing';
import { Kvm } from '@nats-io/kv';
import { z } from 'zod';
import { encode, isJetStreamError, JetStreamApiCodes } from './index.ts';
import type { Bus } from './index.ts';

export const workerIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/);
const configuration = z.object({
  WORKER_LEASE_MS: z.coerce.number().int().min(1000).max(120000).default(6000),
  WORKER_HEARTBEAT_MS: z.coerce.number().int().min(100).max(40000).default(1000),
  WORKER_RECONCILE_MS: z.coerce.number().int().min(50).max(10000).default(500),
  WORKER_VIRTUAL_NODES: z.coerce.number().int().min(1).max(65536).default(128),
});

export type ControlSettings = {
  leaseMs: number;
  heartbeatMs: number;
  reconcileMs: number;
  virtualNodes: number;
};

export function readControlSettings(env: NodeJS.ProcessEnv = process.env): ControlSettings {
  const settings = configuration.parse(env);
  if (settings.WORKER_HEARTBEAT_MS * 3 > settings.WORKER_LEASE_MS) {
    throw new Error('WORKER_HEARTBEAT_MS must be at most a third of WORKER_LEASE_MS');
  }
  return {
    leaseMs: settings.WORKER_LEASE_MS, heartbeatMs: settings.WORKER_HEARTBEAT_MS,
    reconcileMs: settings.WORKER_RECONCILE_MS, virtualNodes: settings.WORKER_VIRTUAL_NODES,
  };
}

const assignmentsSchema = z.strictObject({
  members: z.array(z.uuid()).max(64),
  assignments: z.array(z.uuid().nullable()).min(1).max(256),
});
type Assignments = z.infer<typeof assignmentsSchema>;
export type Plan = Assignments & { version: number };
type Member = { id: string; token: string };

export function assignPartitions(members: Member[], partitions: number, virtualNodes: number): Assignments {
  const ring = new HashRing(virtualNodes);
  const owners = new Map<string, string>();
  const tokens = members.map(({ token }) => token).sort();
  for (const { id, token } of members) {
    const current = owners.get(id);
    if (current === undefined || token < current) owners.set(id, token);
  }
  for (const id of owners.keys()) ring.addNode(id);
  return assignmentsSchema.parse({
    members: tokens,
    assignments: Array.from({ length: partitions }, (_, partition) =>
      owners.size ? owners.get(ring.getNode('partition-' + partition)) : null),
  });
}

export async function openControl(bus: Bus, replicas: number, settings: ControlSettings) {
  const kvm = new Kvm(bus.js);
  const membershipBucket = bus.prefix + '_workers';
  const planBucket = bus.prefix + '_placement';
  const [membership, placement] = await Promise.all([
    kvm.create(membershipBucket, { replicas, ttl: settings.leaseMs, max_bytes: 1024 * 1024 }),
    kvm.create(planBucket, { replicas, max_bytes: 1024 * 1024 }),
  ]);
  return {
    streams: ['KV_' + membershipBucket, 'KV_' + planBucket],
    newRegistration(id: string, partitions: number) {
      const token = randomUUID();
      const key = workerIdSchema.parse(id) + '.' + partitions + '.' + token;
      return {
        token,
        renew: () => membership.put(key, encode({ id, token })),
        close: () => membership.delete(key),
      };
    },
    async members(partitions: number): Promise<Member[]> {
      // Keys carry identity and partition count so a snapshot needs no extra value reads.
      const members: Member[] = [];
      for await (const key of await membership.keys()) {
        const [id, count, token] = key.split('.');
        if (id && Number(count) === partitions && token) {
          members.push({ id: workerIdSchema.parse(id), token: z.uuid().parse(token) });
        }
      }
      return members;
    },
    async readPlan(): Promise<Plan | undefined> {
      const current = await placement.get('plan');
      return current?.operation === 'PUT'
        ? { ...assignmentsSchema.parse(current.json()), version: current.revision }
        : undefined;
    },
    async writePlan(next: Assignments, version: number) {
      try {
        if (version === 0) await placement.create('plan', encode(next));
        else await placement.update('plan', encode(next), version);
      } catch (error) {
        if (!isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequence) &&
          !isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequenceUnknown)) throw error;
      }
    },
  };
}

export type Control = Awaited<ReturnType<typeof openControl>>;

export function startCoordinator(
  control: Control,
  partitions: number,
  settings: ControlSettings,
  onError: (error: unknown) => void = () => {},
) {
  const abort = new AbortController();
  const done = (async () => {
    while (!abort.signal.aborted) {
      try {
        const current = await control.readPlan();
        if (current && current.assignments.length !== partitions) {
          throw new Error('The logical partition count cannot change within a namespace');
        }
        const next = assignPartitions(await control.members(partitions), partitions, settings.virtualNodes);
        if (JSON.stringify(current?.assignments) !== JSON.stringify(next.assignments) ||
            JSON.stringify(current?.members) !== JSON.stringify(next.members)) {
          await control.writePlan(next, current?.version ?? 0);
        }
      } catch (error) {
        onError(error);
      }
      await sleep(settings.reconcileMs, undefined, { signal: abort.signal }).catch(() => {});
    }
  })();
  return { done, stop: async () => { abort.abort(); await done; } };
}
