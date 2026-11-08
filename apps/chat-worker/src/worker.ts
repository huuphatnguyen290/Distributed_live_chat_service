import { compileModeration } from '@live-chat/aho-corasick';
import type { ModerationAction, ModerationResult } from '@live-chat/aho-corasick';
import { decode, encode, partitionConsumer } from '@live-chat/nats-client';
import type { Bus } from '@live-chat/nats-client';
import { publishOutcome } from '@live-chat/nats-client/ownership';
import { ingressSchema, MAX_CONTENT_BYTES } from '@live-chat/protocol';
import pino from 'pino';
import type { WorkerMetrics } from './metrics.ts';

type ChannelModeration = (channelId: string, content: string) => ModerationResult | undefined;

export function createPartitionProcessor(
  bus: Bus, phrases: string[], action: ModerationAction, metrics?: WorkerMetrics, moderateChannel?: ChannelModeration,
) {
  const logger = pino({ name: 'chat-worker' });
  const moderate = compileModeration(phrases, action, MAX_CONTENT_BYTES);
  return async function start(partition: number, fence?: number) {
    const consumer = await partitionConsumer(bus, partition);
    const messages = await consumer.consume({ max_messages: 1 });
    let stopping = false;
    const done = (async () => {
      for await (const message of messages) {
        if (stopping) {
          message.nak();
          break;
        }
        try {
          const parsed = ingressSchema.safeParse(decode(message.data));
          if (!parsed.success || bus.partition(parsed.data.channelId) !== partition) {
            await bus.js.publish(bus.prefix + '.dead.' + partition, encode({
              streamSequence: message.seq, reason: 'INVALID_INGRESS',
            }), { msgID: String(message.seq), expect: { streamName: bus.deadLetters } });
          } else {
            const ingress = parsed.data;
            const started = metrics ? performance.now() : 0;
            const decision = moderateChannel?.(ingress.channelId, ingress.content) ?? moderate(ingress.content);
            if (metrics) metrics.recordModeration(decision.status, (performance.now() - started) / 1000);
            const outcome = { ...ingress, status: decision.status, content: decision.status === 'blocked' ? '' : decision.content };
            if (await publishOutcome(bus, partition, outcome, fence) === 'fenced') {
              message.nak();
              return;
            }
          }
          const confirmed = await message.ackAck().catch((error: unknown) => {
            metrics?.recordAckFailure();
            throw error;
          });
          if (!confirmed) {
            metrics?.recordAckFailure();
            logger.warn({ partition }, 'Ingress acknowledgment was not confirmed');
          }
        } catch {
          metrics?.recordRetry();
          const delay = Math.min(5000, 100 * 2 ** Math.min(message.info.deliveryCount - 1, 8));
          logger.warn({ partition, sequence: message.seq, delay }, 'Retrying ingress processing');
          message.nak(delay);
        }
      }
    })();
    void done.catch(() => undefined);
    return {
      done,
      async stop() {
        stopping = true;
        await messages.close();
        await done;
      },
    };
  };
}

export async function startWorker(bus: Bus, partitions: number[], phrases: string[], action: ModerationAction) {
  const start = createPartitionProcessor(bus, phrases, action);
  const results = await Promise.allSettled(partitions.map((partition) => start(partition)));
  const active = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) {
    await Promise.allSettled(active.map((partition) => partition.stop()));
    throw failed.reason;
  }
  return {
    done: Promise.all(active.map((partition) => partition.done)).then(() => undefined),
    stop: async () => { await Promise.all(active.map((partition) => partition.stop())); },
  };
}
