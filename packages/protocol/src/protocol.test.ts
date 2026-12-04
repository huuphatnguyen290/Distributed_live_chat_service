import { describe, expect, it } from 'vitest';
import { parseClientMessage } from './index.ts';

describe('WebSocket protocol', () => {
  const send = { type: 'SEND_MESSAGE', requestId: 'r-1', channelId: 'main-stage', content: 'Hello 👋' };

  it('preserves valid content and accepts a zero replay cursor', () => {
    expect(parseClientMessage(JSON.stringify(send))).toEqual(send);
    const resume = { type: 'RESUME_SESSION', requestId: 'r-2', channels: [{ channelId: 'main-stage', afterSequence: 0 }] };
    expect(parseClientMessage(JSON.stringify(resume))).toEqual(resume);
  });

  it.each([
    ['invalid JSON', '{'],
    ['non-object JSON', 'false'],
    ['forged identities', JSON.stringify({ ...send, userId: 'someone-else' })],
    ['subject wildcards', JSON.stringify({ ...send, channelId: 'stage.>' })],
    ['blank messages', JSON.stringify({ ...send, content: '   ' })],
    ['oversized UTF-8 content', JSON.stringify({ ...send, content: '💬'.repeat(257) })],
    ['unsupported types', JSON.stringify({ ...send, type: 'FAKE' })],
    ['negative cursors', JSON.stringify({ type: 'RESUME_SESSION', requestId: 'r', channels: [{ channelId: 'stage', afterSequence: -1 }] })],
  ])('rejects %s', (_label, frame) => {
    expect(parseClientMessage(frame)).toBeUndefined();
  });
});
