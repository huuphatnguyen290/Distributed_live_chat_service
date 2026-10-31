import {
  decode, encode, isJetStreamError, JetStreamApiCodes, outcomeSchema, RepublishHeaders,
} from '@live-chat/nats-client';
import type { Bus, BusConfig, Outcome } from '@live-chat/nats-client';
import type { ChatMessage } from '@live-chat/protocol';
import type { ChatBackend, ReplayResult, RoomEvent } from './backend.ts';

function eventFromOutcome(outcome: Outcome, sequence: number): RoomEvent {
  const { channelId, messageId, requestId, userId, username, content, timestamp, status } = outcome;
  return status === 'blocked'
    ? { userId, message: { type: 'MESSAGE_REJECTED', code: 'MODERATION_BLOCKED', messageId, requestId } }
    : { message: { type: 'CHAT_MESSAGE', channelId, messageId, userId, username, content, timestamp, sequence } };
}

export function natsBackend(bus: Bus, config: BusConfig): ChatBackend {
  return {
    async submit(message) {
      await bus.js.publish(bus.ingressSubject(bus.partition(message.channelId)), encode(message), {
        msgID: message.messageId, expect: { streamName: bus.ingress },
      });
      return 'persisted';
    },
    subscribe(channelId, listener) {
      const subscription = bus.connection.subscribe(bus.liveSubject(channelId), {
        callback(error, msg) {
          if (error) return;
          const outcome = outcomeSchema.safeParse(decode(msg.data));
          const sequence = Number(msg.headers?.get(RepublishHeaders.Sequence));
          if (outcome.success && outcome.data.channelId === channelId && Number.isSafeInteger(sequence) && sequence > 0) {
            listener(eventFromOutcome(outcome.data, sequence));
          }
        },
      });
      const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out subscribing to chat')), config.NATS_TIMEOUT_MS);
        timer.unref();
        void bus.connection.flush().then(resolve, reject).finally(() => clearTimeout(timer));
      });
      return { ready, unsubscribe: () => subscription.unsubscribe() };
    },
    async replay(channelId, after, reserve): Promise<ReplayResult> {
      const timeBudget = performance.now() + config.NATS_TIMEOUT_MS;
      const { state } = await bus.manager.streams.info(bus.outcomes);
      if (after > state.last_seq) return { code: 'INVALID_CURSOR' };
      if (after < state.first_seq - 1) return { code: 'REPLAY_GAP' };
      const messages: ChatMessage[] = [];
      let next = after + 1;
      for (let i = 0; next <= state.last_seq; i++) {
        if (i >= 256 || performance.now() > timeBudget) return { code: 'REPLAY_LIMIT' };
        try {
          // The stream leader's message endpoint accepts this filter alongside the starting sequence.
          const query = {
            seq: next, next_by_subj: bus.outcomeSubject(channelId),
          };
          const stored = await bus.manager.streams.getMessage(bus.outcomes, query);
          if (!stored || stored.seq > state.last_seq) break;
          next = stored.seq + 1;
          const parsed = outcomeSchema.parse(decode(stored.data));
          const event = eventFromOutcome(parsed, stored.seq);
          if (event.message.type === 'CHAT_MESSAGE') {
            if (!reserve(Buffer.byteLength(JSON.stringify(event.message)))) return { code: 'REPLAY_LIMIT' };
            messages.push(event.message);
          }
        } catch (error) {
          if (isJetStreamError(error, JetStreamApiCodes.NoMessageFound)) break;
          throw error;
        }
      }
      return { messages };
    },
  };
}
