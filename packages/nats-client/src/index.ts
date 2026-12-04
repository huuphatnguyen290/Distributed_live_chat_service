import { partitionFor } from '@live-chat/consistent-hashing';
import { ingressSchema, MAX_CONTENT_BYTES } from '@live-chat/protocol';
import {
  AckPolicy, DeliverPolicy, DiscardPolicy, JetStreamApiCodes, JetStreamApiError, RepublishHeaders,
  RetentionPolicy, StorageType, jetstream, jetstreamManager,
} from '@nats-io/jetstream';
import { connect, nanos } from '@nats-io/transport-node';
import { z } from 'zod';
import type { StreamConfig } from '@nats-io/jetstream';

const busConfigSchema = z.object({
  NATS_URLS: z.string().min(1).transform((urls) => urls.split(',').map((url) => url.trim()))
    .pipe(z.array(z.url({ protocol: /^nats$/ })).min(1)),
  NATS_USERNAME: z.string().min(1),
  NATS_PASSWORD: z.string().min(1),
  NATS_NAMESPACE: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/).default('chat'),
  NATS_REPLICAS: z.coerce.number().int().min(1).max(5).default(3),
  CHAT_PARTITIONS: z.coerce.number().int().min(1).max(256).default(64),
  CHAT_ACK_WAIT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),
  NATS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10000).default(2000),
});

export type BusConfig = z.infer<typeof busConfigSchema>;

export function readBusConfig(env: NodeJS.ProcessEnv = process.env): BusConfig {
  const result = busConfigSchema.safeParse(env);
  if (!result.success) {
    throw new Error('Invalid broker configuration: ' + result.error.issues.map((issue) => issue.path.join('.')).join(', '));
  }
  return result.data;
}

export const outcomeSchema = ingressSchema.extend({
  content: z.string().max(MAX_CONTENT_BYTES).refine(
    (value) => new TextEncoder().encode(value).length <= MAX_CONTENT_BYTES,
  ),
  status: z.enum(['accepted', 'flagged', 'blocked']),
});
export type Outcome = z.infer<typeof outcomeSchema>;
export { RepublishHeaders };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encode(data: object): Uint8Array {
  return encoder.encode(JSON.stringify(data));
}

export function decode(data: Uint8Array): unknown {
  try {
    return JSON.parse(decoder.decode(data));
  } catch {
    return undefined;
  }
}

export async function connectBus(config: BusConfig) {
  const connection = await connect({
    servers: config.NATS_URLS,
    user: config.NATS_USERNAME,
    pass: config.NATS_PASSWORD,
    timeout: config.NATS_TIMEOUT_MS,
    maxReconnectAttempts: -1,
    reconnectTimeWait: 500,
    ignoreClusterUpdates: true,
  });
  try {
    const manager = await jetstreamManager(connection, { timeout: config.NATS_TIMEOUT_MS });
    const js = jetstream(connection, { timeout: config.NATS_TIMEOUT_MS });
    const prefix = config.NATS_NAMESPACE;
    return {
      connection, manager, js, prefix, partitions: config.CHAT_PARTITIONS, ackWaitMs: config.CHAT_ACK_WAIT_MS,
      ingress: prefix + '_INGRESS', outcomes: prefix + '_OUTCOMES', deadLetters: prefix + '_DEAD',
      partition: (channelId: string) => partitionFor(channelId, config.CHAT_PARTITIONS),
      ingressSubject: (partition: number) => prefix + '.ingress.' + partition,
      outcomeSubject: (channelId: string, messageId = '*') => prefix + '.outcome.' + channelId + '.' + messageId,
      liveSubject: (channelId: string) => prefix + '.live.' + channelId + '.*',
    };
  } catch (error) {
    await connection.close();
    throw error;
  }
}

export type Bus = Awaited<ReturnType<typeof connectBus>>;

export function isJetStreamError(error: unknown, code: JetStreamApiCodes): boolean {
  return error instanceof JetStreamApiError && error.code === code;
}

export { JetStreamApiCodes };

export async function provision(bus: Bus, config: BusConfig) {
  const dayMs = 24 * 60 * 60 * 1000;
  const common = { storage: StorageType.File, num_replicas: config.NATS_REPLICAS };
  await bus.manager.streams.add({
    ...common, name: bus.ingress, subjects: [bus.prefix + '.ingress.*'],
    retention: RetentionPolicy.Workqueue, discard: DiscardPolicy.New,
    max_age: nanos(dayMs), max_bytes: 256 * 1024 * 1024, duplicate_window: nanos(2 * 60 * 1000),
  });
  const outcomes = {
    ...common, name: bus.outcomes, subjects: [bus.prefix + '.outcome.*.*', bus.prefix + '.owner.*.*'],
    retention: RetentionPolicy.Limits, discard: DiscardPolicy.New,
    max_age: nanos(dayMs * 2), max_bytes: 512 * 1024 * 1024, max_msgs_per_subject: 1,
    discard_new_per_subject: true,
    republish: { src: bus.prefix + '.outcome.*.*', dest: bus.prefix + '.live.{{wildcard(1)}}.{{wildcard(2)}}' },
  } satisfies Partial<StreamConfig>;
  try {
    const existing = await bus.manager.streams.info(bus.outcomes);
    if (!existing.config.subjects.includes(bus.prefix + '.owner.*.*')) {
      await bus.manager.streams.update(bus.outcomes, { subjects: outcomes.subjects });
    }
  } catch (error) {
    if (!isJetStreamError(error, JetStreamApiCodes.StreamNotFound)) throw error;
    await bus.manager.streams.add(outcomes);
  }
  await bus.manager.streams.add({
    ...common, name: bus.deadLetters, subjects: [bus.prefix + '.dead.*'],
    retention: RetentionPolicy.Limits, discard: DiscardPolicy.Old,
    max_age: nanos(dayMs * 7), max_bytes: 32 * 1024 * 1024,
  });
}

export async function partitionConsumer(bus: Bus, partition: number) {
  const durable = 'partition-' + partition;
  await bus.manager.consumers.add(bus.ingress, {
    durable_name: durable,
    filter_subject: bus.ingressSubject(partition),
    deliver_policy: DeliverPolicy.All,
    ack_policy: AckPolicy.Explicit,
    ack_wait: nanos(bus.ackWaitMs),
    max_ack_pending: 1,
    max_deliver: -1,
  });
  return bus.js.consumers.get(bus.ingress, durable);
}
