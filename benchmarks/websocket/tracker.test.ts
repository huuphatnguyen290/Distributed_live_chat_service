import { expect, it } from 'vitest';
import { DeliveryTracker } from './tracker.ts';

it('counts expected, duplicate, missing and out-of-order deliveries independently of ack order', () => {
  const ledger = new DeliveryTracker();
  const viewer = { cursor: 0, slot: 0, channel: 'load-0' };
  ledger.sent('a', 'load-0', 2, 1);
  ledger.sent('b', 'load-0', 2, 2);
  ledger.delivery('a', 'a-id', 4, viewer, 3);
  ledger.ack('b', 'b-id');
  ledger.ack('a', 'a-id');
  ledger.delivery('a', 'a-id', 4, viewer, 4);
  ledger.delivery('b', 'b-id', 3, viewer, 4);
  expect(ledger.summary()).toMatchObject({
    sent: 2, acknowledged: 2, expected: 4, received: 2, missing: 2, duplicates: 1, outOfOrder: 1, idConflicts: 0,
  });
});

it('tracks rejects and unconfirmed sends without calling them missing accepted deliveries', () => {
  const ledger = new DeliveryTracker();
  ledger.sent('blocked', 'load-0', 30, 1);
  ledger.ack('blocked', 'id');
  ledger.reject('blocked');
  ledger.sent('unknown', 'load-0', 30, 1);
  expect(ledger.summary()).toMatchObject({
    sent: 2, acknowledged: 1, rejected: 1, unconfirmed: 1, expected: 0, missing: 0, latencyMs: null,
  });
});
