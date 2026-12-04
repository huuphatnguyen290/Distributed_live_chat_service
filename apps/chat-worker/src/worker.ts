import { compileModeration } from '@live-chat/aho-corasick';
import type { ModerationAction } from '@live-chat/aho-corasick';
import {
  decode, encode, isJetStreamError, JetStreamApiCodes, partitionConsumer,
} from '@live-chat/nats-client';
import type { Bus } from '@live-chat/nats-client';
import { ingressSchema, MAX_CONTENT_BYTES } from '@live-chat/protocol';
import pino from 'pino';

export async function startWorker(bus: Bus, partitions: number[], phrases: string[], action: ModerationAction) {
  const logger = pino({ name: 'chat-worker' });
  const moderate = compileModeration(phrases, action, MAX_CONTENT_BYTES);
  let stopping = false;
  const consumers = await Promise.all(partitions.map((partition) => partitionConsumer(bus, partition)));
  const subscriptions: Awaited<ReturnType<(typeof consumers)[number]['consume']>>[] = [];
  try {
    for (const consumer of consumers) subscriptions.push(await consumer.consume({ max_messages: 1 }));
  } catch (error) {
    await Promise.allSettled(subscriptions.map((subscription) => subscription.close()));
    throw error;
  }

  const done = Promise.all(subscriptions.map(async (messages, index) => {
    const partition = partitions[index]!;
    for await (const message of messages) {
      if (stopping) break;
      try {
        const parsed = ingressSchema.safeParse(decode(message.data));
        if (!parsed.success) {
          await bus.js.publish(bus.prefix + '.dead.' + partition, encode({
            streamSequence: message.seq, reason: 'INVALID_INGRESS',
          }), { msgID: String(message.seq), expect: { streamName: bus.deadLetters } });
        } else {
          const ingress = parsed.data;
          const decision = moderate(ingress.content);
          const subject = bus.outcomeSubject(ingress.channelId, ingress.messageId);
          const outcome = { ...ingress, status: decision.status, content: decision.status === 'blocked' ? '' : decision.content };
          try {
            await bus.js.publish(subject, encode(outcome), {
              msgID: ingress.messageId,
              expect: { streamName: bus.outcomes, lastSubjectSequence: 0 },
            });
          } catch (error) {
            if (!isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequence)) throw error;
          }
        }
        if (!(await message.ackAck())) logger.warn({ partition }, 'Ingress acknowledgment was not confirmed');
      } catch {
        const delay = Math.min(5000, 100 * 2 ** Math.min(message.info.deliveryCount - 1, 8));
        logger.warn({ partition, sequence: message.seq, delay }, 'Retrying ingress processing');
        message.nak(delay);
      }
    }
  })).then(() => undefined);
  void done.catch(() => undefined);

  return {
    done,
    async stop() {
      stopping = true;
      await Promise.allSettled(subscriptions.map((subscription) => subscription.close()));
      await done;
    },
  };
}
