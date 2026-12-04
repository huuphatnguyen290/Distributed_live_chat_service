import { expect, it } from 'vitest';
import { AhoCorasick } from '@live-chat/aho-corasick';
import { traceTrie } from './trie.ts';

it('traces fallback transitions without hiding matches that overlap', () => {
  const phrases = ['he', 'she', 'his', 'hers'];
  const trace = traceTrie(phrases, 'ushers');
  expect(trace.nodes[trace.steps[4]!.state]?.prefix).toBe('she');
  expect(trace.steps[5]!.failed.map((id) => trace.nodes[id]?.prefix)).toEqual(['he']);
  expect(trace.nodes[trace.steps[6]!.state]?.prefix).toBe('hers');
  expect(new AhoCorasick(phrases).search(trace.input).map(({ pattern }) => pattern)).toEqual(['she', 'he', 'hers']);
});

it('caps diagram complexity independently of production matching', () => {
  const phrases = Array.from({ length: 300 }, (_, n) => 'abc' + n);
  const trace = traceTrie(phrases, 'abc299');
  expect(trace.truncated).toBe(true);
  expect(trace.nodes).toHaveLength(82);
  expect(new AhoCorasick(phrases).containsBannedPhrase('abc299')).toBe(true);
});
