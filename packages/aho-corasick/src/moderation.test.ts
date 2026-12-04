import { expect, it } from 'vitest';
import { AhoCorasick, compileModeration } from './index.ts';

it('follows failure and output links and returns overlapping phrase spans', () => {
  const matcher = new AhoCorasick(['he', 'she', 'his', 'hers']);
  expect(matcher.search('ushers')).toEqual([
    { pattern: 'she', startIndex: 1, endIndex: 4 },
    { pattern: 'he', startIndex: 2, endIndex: 4 },
    { pattern: 'hers', startIndex: 2, endIndex: 6 },
  ]);
});

it('deduplicates equivalent patterns and reports offsets into normalized UTF-16 text', () => {
  const matcher = new AhoCorasick(['café', 'CAFÉ', '']);
  expect(matcher.search('🌮 ＣＡＦＥ\u0301')).toEqual([{ pattern: 'café', startIndex: 3, endIndex: 7 }]);
  expect(matcher.containsBannedPhrase('ＣＡＦÉ!')).toBe(true);
  expect(new AhoCorasick([]).containsBannedPhrase('café')).toBe(false);
});

it('blocks, replaces overlapping matches, flags, or allows an input', () => {
  expect(compileModeration(['bad'], 'block')('bad')).toEqual({ status: 'blocked' });
  expect(compileModeration(['bad', 'ad day'], 'replace')('A BAD DAY!')).toEqual({
    status: 'accepted', content: 'a [removed]!',
  });
  expect(compileModeration(['bad'], 'flag')('BAD')).toEqual({ status: 'flagged', content: 'BAD' });
  expect(compileModeration(['bad'], 'block')('Hello')).toEqual({ status: 'accepted', content: 'Hello' });
});

it('finds phrases at the end of a large dictionary', () => {
  const matcher = new AhoCorasick(Array.from({ length: 50000 }, (_, id) => 'phrase-' + id.toString().padStart(5, '0')));
  expect(matcher.containsBannedPhrase('Clean test')).toBe(false);
  expect(matcher.containsBannedPhrase('phrase-49999')).toBe(true);
});

it('coalesces adjacent replacements and blocks replacements that exceed the output byte budget', () => {
  const moderate = compileModeration(['x'], 'replace', 1024);
  expect(moderate('x'.repeat(1024))).toEqual({ status: 'accepted', content: '[removed]' });
  expect(moderate('x '.repeat(512))).toEqual({ status: 'blocked' });
});
