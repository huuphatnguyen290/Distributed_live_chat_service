import { expect, it } from 'vitest';
import { HashRing, partitionFor } from './index.ts';

it('looks up the clockwise owner and wraps at the end', () => {
  const values: Record<string, bigint> = { '["a",0]': 10n, '["b",0]': 20n, middle: 15n, high: 30n };
  const ring = new HashRing(1, (value) => values[value]!);
  expect(() => ring.getNode('middle')).toThrow();
  ring.addNode('b');
  ring.addNode('a');
  expect(ring.getNodes()).toEqual(['a', 'b']);
  expect(ring.getNode('middle')).toBe('b');
  expect(ring.getNode('high')).toBe('a');
  ring.removeNode('a');
  expect(ring.getNode('high')).toBe('b');
});

it('settles equal positions deterministically across membership insertion orders', () => {
  const a = new HashRing(4, () => 7n);
  const b = new HashRing(4, () => 7n);
  for (const id of ['a', 'b']) a.addNode(id);
  for (const id of ['b', 'a']) b.addNode(id);
  expect(a.getNode('channel')).toBe('a');
  expect(b.getNode('channel')).toBe('a');
});

it('moves keys only onto a newly added node and restores the original assignments on removal', () => {
  const ring = new HashRing();
  for (const id of ['worker-1', 'worker-2', 'worker-3', 'worker-4']) ring.addNode(id);
  const keys = Array.from({ length: 5000 }, (_, index) => 'channel-' + index);
  const before = keys.map((key) => ring.getNode(key));
  ring.addNode('worker-5');
  const after = keys.map((key) => ring.getNode(key));
  const moved = after.filter((id, index) => id !== before[index]);
  expect(moved.length / keys.length).toBeGreaterThan(0.1);
  expect(moved.length / keys.length).toBeLessThan(0.35);
  expect(new Set(moved)).toEqual(new Set(['worker-5']));
  ring.removeNode('worker-5');
  expect(keys.map((key) => ring.getNode(key))).toEqual(before);
});

it('places more keys on a weighted node and validates partition counts', () => {
  const ring = new HashRing();
  ring.addNode('small');
  ring.addNode('large', 3);
  let large = 0;
  for (let i = 0; i < 2000; i++) if (ring.getNode('key-' + i) === 'large') large++;
  expect(large).toBeGreaterThan(1200);
  expect(partitionFor('general', 1)).toBe(0);
  expect(() => partitionFor('general', 0)).toThrow();
});
