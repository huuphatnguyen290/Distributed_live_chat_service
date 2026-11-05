import { describe, expect, it } from 'vitest';
import { createWorkerMetrics } from './metrics.ts';

describe('worker metrics', () => {
  it('exports real moderation counters and cumulative duration buckets', () => {
    const metrics = createWorkerMetrics();
    metrics.recordModeration('accepted', 0.00001);
    metrics.recordModeration('blocked', 0.001);
    metrics.recordModeration('flagged', 0.1);
    metrics.recordAckFailure();
    metrics.recordRetry();

    const samples = metrics.exposition().trim().split('\n');
    const expected = [
      'chat_worker_moderation_allowed_total 1',
      'chat_worker_moderation_blocked_total 1',
      'chat_worker_moderation_flagged_total 1',
      'chat_worker_moderation_duration_seconds_count 3',
      'chat_worker_moderation_duration_seconds_bucket{le="0.0001"} 1',
      'chat_worker_moderation_duration_seconds_bucket{le="0.001"} 2',
      'chat_worker_moderation_duration_seconds_bucket{le="+Inf"} 3',
      'chat_worker_ack_failures_total 1',
      'chat_worker_retries_total 1',
    ];
    expect(samples).toEqual(expect.arrayContaining(expected));
  });
});
