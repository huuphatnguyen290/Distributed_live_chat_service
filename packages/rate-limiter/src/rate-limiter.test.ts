import { expect, it } from 'vitest';
import { TokenBucket, takeFrom } from './index.ts';

it('refills gradually after consuming a burst', () => {
  const bucket = new TokenBucket(2, 2, 0);
  expect(takeFrom([bucket], 0)).toBe(true);
  expect(takeFrom([bucket], 0)).toBe(true);
  expect(takeFrom([bucket], 499)).toBe(false);
  expect(takeFrom([bucket], 500)).toBe(true);
  expect(takeFrom([bucket], 500)).toBe(false);
  expect(bucket.isFull(1500)).toBe(true);
});

it('charges every bucket only when all of them have capacity', () => {
  const user = new TokenBucket(1, 1, 0);
  const room = new TokenBucket(1, 1, 0);
  expect(takeFrom([room], 0)).toBe(true);
  expect(takeFrom([user, room], 0)).toBe(false);
  expect(takeFrom([user], 0)).toBe(true);
});
