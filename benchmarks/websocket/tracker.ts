import { createHistogram } from 'node:perf_hooks';
import type { RecordableHistogram } from 'node:perf_hooks';

export type ViewerCursor = { cursor: number; slot: number; channel: string };
type Delivery = {
  channel: string; started: number; recipients: number; seen: Uint32Array; received: number;
  messageId?: string; acknowledged: boolean; rejected: boolean;
};

export function recordMs(histogram: RecordableHistogram, milliseconds: number) {
  histogram.record(Math.max(1, Math.round(milliseconds * 1_000_000)));
}

export function summarizeLatency(histogram: RecordableHistogram): LatencyStats | null {
  if (histogram.count === 0) return null;
  return {
    samples: histogram.count, mean: histogram.mean / 1_000_000, max: histogram.max / 1_000_000,
    p50: histogram.percentile(50) / 1_000_000, p90: histogram.percentile(90) / 1_000_000,
    p95: histogram.percentile(95) / 1_000_000, p99: histogram.percentile(99) / 1_000_000,
  };
}

type LatencyStats = { samples: number; mean: number; max: number; p50: number; p90: number; p95: number; p99: number };

export class DeliveryTracker {
  private readonly messages = new Map<string, Delivery>();
  private readonly latency = createHistogram();
  private duplicates = 0;
  private outOfOrder = 0;
  private idConflicts = 0;

  sent(key: string, channel: string, recipients: number, now: number) {
    this.messages.set(key, {
      channel, started: now, recipients, seen: new Uint32Array(Math.ceil(recipients / 32)),
      received: 0, acknowledged: false, rejected: false,
    });
  }

  private matchId(record: Delivery, messageId: string) {
    if (record.messageId !== undefined && record.messageId !== messageId) {
      this.idConflicts++;
      return false;
    }
    record.messageId = messageId;
    return true;
  }

  ack(key: string, messageId: string) {
    const record = this.messages.get(key);
    if (record && this.matchId(record, messageId)) record.acknowledged = true;
  }

  reject(key: string) {
    const record = this.messages.get(key);
    if (record) record.rejected = true;
  }

  delivery(key: string, messageId: string, sequence: number, viewer: ViewerCursor, now: number) {
    const record = this.messages.get(key);
    const earlier = sequence < viewer.cursor;
    viewer.cursor = Math.max(viewer.cursor, sequence);
    if (!record || record.channel !== viewer.channel || viewer.slot < 0 || viewer.slot >= record.recipients ||
        !this.matchId(record, messageId)) return;
    const offset = viewer.slot >>> 5;
    const mask = 1 << (viewer.slot & 31);
    const seen = record.seen[offset]!;
    if (seen & mask) {
      this.duplicates++;
      return;
    }
    if (earlier) this.outOfOrder++;
    record.seen[offset] = seen | mask;
    record.received++;
    recordMs(this.latency, now - record.started);
  }

  summary() {
    let acknowledged = 0;
    let rejected = 0;
    let expected = 0;
    let received = 0;
    let acceptedObserved = 0;
    let uniqueDeliveries = 0;
    for (const record of this.messages.values()) {
      if (record.acknowledged) acknowledged++;
      if (record.rejected) rejected++;
      if (record.received > 0) acceptedObserved++;
      uniqueDeliveries += record.received;
      if (record.acknowledged && !record.rejected) {
        expected += record.recipients;
        received += record.received;
      }
    }
    return {
      sent: this.messages.size, acknowledged, unconfirmed: this.messages.size - acknowledged, rejected,
      expected, received, missing: expected - received, acceptedObserved, uniqueDeliveries,
      duplicates: this.duplicates, outOfOrder: this.outOfOrder, idConflicts: this.idConflicts,
      latencyMs: summarizeLatency(this.latency),
    };
  }
}
