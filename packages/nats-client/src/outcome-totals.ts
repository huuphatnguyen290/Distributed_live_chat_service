import { AckPolicy, DeliverPolicy } from '@nats-io/jetstream';
import { Kvm } from '@nats-io/kv';
import { z } from 'zod';
import { decode, encode, isJetStreamError, JetStreamApiCodes, outcomeSchema } from './index.ts';
import type { Bus } from './index.ts';

const totalsSchema = z.strictObject({
  sequence: z.number().int().positive(),
  accepted: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
});

export type OutcomeTotals = z.infer<typeof totalsSchema>;

function staleRevision(error: unknown) {
  return isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequence) ||
    isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequenceUnknown);
}

export async function startOutcomeTotals(bus: Bus, replicas: number, onError: (error: unknown) => void = () => {}) {
  const bucketName = bus.prefix + '_totals';
  const totals = await new Kvm(bus.js).create(bucketName, {
    replicas, history: 1, allow_direct: false, max_bytes: 16 * 1024 * 1024,
  });
  const name = 'channel-totals';
  await bus.manager.consumers.add(bus.outcomes, {
    durable_name: name,
    filter_subject: bus.outcomeSubject('*'),
    deliver_policy: DeliverPolicy.All,
    ack_policy: AckPolicy.Explicit,
    max_ack_pending: 1,
  });
  const consumer = await bus.js.consumers.get(bus.outcomes, name);
  const kvUpdates = await totals.watch();
  const cache = new Map<string, OutcomeTotals>();
  let stopping = false;
  const updateCache = (channelId: string, state: OutcomeTotals) => {
    if (state.sequence > (cache.get(channelId)?.sequence ?? 0)) cache.set(channelId, state);
  };

  const watch = (async () => {
    for await (const entry of kvUpdates) {
      if (entry.operation === 'PUT') updateCache(entry.key, totalsSchema.parse(entry.json()));
    }
  })();

  async function record(channelId: string, sequence: number, blocked: boolean) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const entry = await totals.get(channelId);
      const old = entry?.operation === 'PUT' ? totalsSchema.parse(entry.json()) : undefined;
      if (old && old.sequence >= sequence) {
        updateCache(channelId, old);
        return;
      }
      const next = {
        sequence, accepted: (old?.accepted ?? 0) + Number(!blocked), rejected: (old?.rejected ?? 0) + Number(blocked),
      };
      try {
        await totals.put(channelId, encode(next), { previousSeq: entry?.revision ?? 0 });
        updateCache(channelId, next);
        return;
      } catch (error) {
        if (!staleRevision(error)) throw error;
      }
    }
    throw new Error('Channel totals changed concurrently');
  }

  const messages = await consumer.consume({ max_messages: 1 }).catch((error: unknown) => {
    kvUpdates.stop();
    throw error;
  });
  const consume = (async () => {
    for await (const message of messages) {
      if (stopping) {
        message.nak();
        break;
      }
      try {
        const outcome = outcomeSchema.parse(decode(message.data));
        await record(outcome.channelId, message.seq, outcome.status === 'blocked');
        if (!(await message.ackAck())) onError(new Error('Channel totals acknowledgment was not confirmed'));
      } catch (error) {
        onError(error);
        message.nak(500);
      }
    }
  })();
  const done = Promise.all([consume, watch]).then(() => undefined);
  void done.catch(() => {});
  return {
    get: (channelId: string) => cache.get(channelId),
    done,
    async stop() {
      stopping = true;
      kvUpdates.stop();
      await messages.close();
      await done;
    },
  };
}
