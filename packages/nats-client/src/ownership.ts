import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { decode, encode, isJetStreamError, JetStreamApiCodes } from './index.ts';
import type { Bus, Outcome } from './index.ts';

const ownerSchema = z.strictObject({ owner: z.string().min(1).nullable(), version: z.number().int().nonnegative() });
export type Owner = z.infer<typeof ownerSchema>;

function ownerSubject(bus: Bus, partition: number, suffix = '*') {
  return bus.prefix + '.owner.' + partition + '.' + suffix;
}

function sequenceChanged(error: unknown) {
  return isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequence) ||
    isJetStreamError(error, JetStreamApiCodes.StreamWrongLastSequenceUnknown);
}

export async function readOwner(bus: Bus, partition: number) {
  const stored = await bus.manager.streams.getMessage(bus.outcomes, { last_by_subj: ownerSubject(bus, partition) });
  return stored ? { sequence: stored.seq, record: ownerSchema.parse(decode(stored.data)) } : undefined;
}

export async function setOwner(bus: Bus, partition: number, expectedSequence: number, record: Owner) {
  try {
    const ack = await bus.js.publish(ownerSubject(bus, partition, randomUUID()), encode(record), {
      expect: {
        streamName: bus.outcomes, lastSubjectSequence: expectedSequence,
        lastSubjectSequenceSubject: ownerSubject(bus, partition),
      },
    });
    return ack.seq;
  } catch (error) {
    if (!sequenceChanged(error)) throw error;
    return undefined;
  }
}

export async function publishOutcome(bus: Bus, partition: number, outcome: Outcome, fence?: number) {
  const subject = bus.outcomeSubject(outcome.channelId, outcome.messageId);
  try {
    await bus.js.publish(subject, encode(outcome), {
      msgID: outcome.messageId,
      expect: {
        streamName: bus.outcomes,
        lastSubjectSequence: fence ?? 0,
        ...(fence === undefined ? {} : { lastSubjectSequenceSubject: ownerSubject(bus, partition) }),
      },
    });
    return 'persisted';
  } catch (error) {
    if (fence === undefined && sequenceChanged(error)) return 'persisted';
    // An expired deduplication entry can still have an immutable stored outcome.
    const existing = await bus.manager.streams.getMessage(bus.outcomes, { last_by_subj: subject });
    if (existing) return 'persisted';
    if (fence !== undefined && sequenceChanged(error)) return 'fenced';
    throw error;
  }
}
