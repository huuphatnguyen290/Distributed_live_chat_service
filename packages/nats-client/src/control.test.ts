import { expect, it } from 'vitest';
import { assignPartitions } from './control.ts';

const first = '5a2e1b11-d733-4c00-b96c-94128c3d4160';
const duplicate = '6a2e1b11-d733-4c00-b96c-94128c3d4160';
const second = '7a2e1b11-d733-4c00-b96c-94128c3d4160';

it('selects a deterministic process for duplicate worker IDs and retains live standby IDs', () => {
  const a = { id: 'worker-1', token: first };
  const standby = { id: 'worker-1', token: duplicate };
  const b = { id: 'worker-2', token: second };
  const plan = assignPartitions([standby, b, a], 64, 128);
  expect(plan).toEqual(assignPartitions([a, standby, b], 64, 128));
  expect(new Set(plan.assignments)).toEqual(new Set([first, second]));
  expect(plan.members).toEqual([first, duplicate, second]);
});

it('preserves all partition slots when the membership set is empty', () => {
  expect(assignPartitions([], 3, 128)).toEqual({ members: [], assignments: [null, null, null] });
});
