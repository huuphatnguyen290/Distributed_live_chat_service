import { Kvm } from '@nats-io/kv';
import type { KvEntry } from '@nats-io/kv';
import { channelIdSchema } from '@live-chat/protocol';
import { z } from 'zod';
import { encode, isJetStreamError, JetStreamApiCodes } from './index.ts';
import type { Bus } from './index.ts';

const maxPolicyBytes = 12 * 1024;
const encoder = new TextEncoder();
const channelFields = {
  id: channelIdSchema,
  name: z.string().trim().min(1).max(80),
  rateLimit: z.strictObject({
    rate: z.number().int().min(1).max(10_000),
    burst: z.number().int().min(1).max(10_000),
  }).optional(),
  moderation: z.strictObject({
    action: z.enum(['block', 'flag', 'replace']),
    phrases: z.array(z.string().trim().min(1).max(200)).max(256),
  }).optional(),
};

function fitsPolicy(value: unknown) {
  return encoder.encode(JSON.stringify(value)).byteLength <= maxPolicyBytes;
}

export const channelPolicyInputSchema = z.strictObject(channelFields)
  .refine((value) => fitsPolicy({ ...value, createdAt: Number.MAX_SAFE_INTEGER }), 'Channel policy exceeds 12 KiB');
export const channelPolicySchema = z.strictObject({
  ...channelFields,
  createdAt: z.number().int().nonnegative(),
}).refine(fitsPolicy, 'Channel policy exceeds 12 KiB');

const recordSchema = z.union([
  channelPolicySchema,
  z.strictObject({ id: channelIdSchema, deletedAt: z.number().int().nonnegative() }),
]);
const revisionSchema = z.number().int().positive();

export type ChannelPolicyInput = z.infer<typeof channelPolicyInputSchema>;
export type ChannelPolicy = z.infer<typeof channelPolicySchema>;
export type ChannelUpdateInput = Omit<ChannelPolicyInput, 'id'> & { id?: string };
export type VersionedChannel = { policy: ChannelPolicy; revision: number };
export type ChannelChange = { id: string; policy: ChannelPolicy | null; revision: number };

export class ChannelConflictError extends Error {
  constructor(id: string) {
    super('Channel ID or revision conflicts with the catalog: ' + id);
    this.name = 'ChannelConflictError';
  }
}

export class ChannelNotFoundError extends Error {
  constructor(id: string) {
    super('Channel not found: ' + id);
    this.name = 'ChannelNotFoundError';
  }
}

function conflict(error: unknown) {
  return isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequence) ||
    isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequenceUnknown);
}

function channelChange(entry: KvEntry): ChannelChange {
  const id = channelIdSchema.parse(entry.key);
  if (entry.operation !== 'PUT') return { id, revision: entry.revision, policy: null };
  const value = recordSchema.parse(entry.json());
  if (value.id !== id) throw new Error('Stored channel ID differs from its catalog key');
  return { id, revision: entry.revision, policy: 'deletedAt' in value ? null : value };
}

export async function openChannelCatalog(bus: Bus, replicas: number) {
  const bucket = bus.prefix + '_channels';
  const kv = await new Kvm(bus.js).create(bucket, {
    replicas, history: 1, allow_direct: false,
    max_bytes: 32 * 1024 * 1024, maxValueSize: maxPolicyBytes + 512,
  });

  async function get(id: string): Promise<VersionedChannel | undefined> {
    const entry = await kv.get(channelIdSchema.parse(id));
    if (!entry) return undefined;
    const { policy, revision } = channelChange(entry);
    if (policy) return { policy, revision };
  }

  async function create(input: ChannelPolicyInput): Promise<VersionedChannel> {
    const policy = channelPolicySchema.parse({ ...input, createdAt: Date.now() });
    try {
      // Tombstones are retained PUT values, so a create cannot reuse a deleted channel ID.
      const revision = await kv.put(policy.id, encode(policy), { previousSeq: 0 });
      return { policy, revision };
    } catch (error) {
      if (conflict(error)) throw new ChannelConflictError(policy.id);
      throw error;
    }
  }

  async function current(id: string, revision: number): Promise<VersionedChannel> {
    revisionSchema.parse(revision);
    const existing = await get(id);
    if (!existing) throw new ChannelNotFoundError(id);
    if (existing.revision !== revision) throw new ChannelConflictError(id);
    return existing;
  }

  async function write(id: string, revision: number, value: z.infer<typeof recordSchema>) {
    try {
      return await kv.update(id, encode(value), revision);
    } catch (error) {
      if (conflict(error)) throw new ChannelConflictError(id);
      throw error;
    }
  }

  return {
    stream: 'KV_' + bucket,
    get,
    create,
    async seed(ids: readonly string[]) {
      const unique = [...new Set(ids.map((id) => channelIdSchema.parse(id)))];
      for (let i = 0; i < unique.length; i += 16) {
        await Promise.all(unique.slice(i, i + 16).map(async (id) => {
          try {
            await create({ id, name: id });
          } catch (error) {
            if (!(error instanceof ChannelConflictError)) throw error;
          }
        }));
      }
    },
    async list(): Promise<VersionedChannel[]> {
      const active = new Map<string, VersionedChannel>();
      // History depth 1 retains the latest record per key, including tombstones.
      for await (const entry of await kv.history()) {
        const change = channelChange(entry);
        if (change.policy) active.set(change.id, { policy: change.policy, revision: change.revision });
        else active.delete(change.id);
      }
      return [...active.values()].sort((left, right) => left.policy.id.localeCompare(right.policy.id));
    },
    async update(id: string, revision: number, input: ChannelUpdateInput): Promise<VersionedChannel> {
      if (input.id !== undefined && input.id !== id) throw new ChannelConflictError(id);
      const { policy: { createdAt } } = await current(id, revision);
      const policy = channelPolicySchema.parse({ ...input, id, createdAt });
      return { policy, revision: await write(id, revision, policy) };
    },
    async delete(id: string, revision: number) {
      await current(id, revision);
      await write(id, revision, { id, deletedAt: Date.now() });
    },
    async watch() {
      const watcher = await kv.watch();
      async function* entries(): AsyncIterable<ChannelChange> {
        try {
          for await (const entry of watcher) yield channelChange(entry);
        } finally {
          watcher.stop();
        }
      }
      return { entries: entries(), stop: () => watcher.stop() };
    },
  };
}

export type ChannelCatalog = Awaited<ReturnType<typeof openChannelCatalog>>;

export async function followChannels(catalog: ChannelCatalog, apply: (change: ChannelChange) => void) {
  const watcher = await catalog.watch();
  const revisions = new Map<string, number>();
  function observe(change: ChannelChange) {
    if (change.revision <= (revisions.get(change.id) ?? 0)) return;
    revisions.set(change.id, change.revision);
    apply(change);
  }
  try {
    for (const { policy, revision } of await catalog.list()) observe({ id: policy.id, policy, revision });
  } catch (error) {
    watcher.stop();
    throw error;
  }
  const done = (async () => {
    for await (const change of watcher.entries) observe(change);
  })();
  return { done, stop: watcher.stop };
}
