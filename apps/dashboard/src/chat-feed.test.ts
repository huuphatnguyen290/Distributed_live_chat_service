import { expect, it } from 'vitest';
import type { ChatMessage } from '@live-chat/protocol';
import { appendMessage, updateReceipt } from './chat-feed.ts';

function frame(sequence: number): ChatMessage {
  return { type: 'CHAT_MESSAGE', sequence, messageId: String(sequence), channelId: 'general',
    timestamp: sequence, userId: 'u', username: 'U', content: 'hello' };
}

it('merges overlapping replay and live frames and retains the newest messages', () => {
  let messages: ChatMessage[] = [];
  for (let n = 0; n < 130; n++) messages = appendMessage(messages, frame(n));
  expect(messages).toHaveLength(120);
  expect(messages[0]?.sequence).toBe(10);
  expect(appendMessage(messages, frame(25))).toBe(messages);
  const replayed = appendMessage(messages.filter((item) => item.sequence !== 47), frame(47));
  expect(replayed[37]?.sequence).toBe(47);
});

it('keeps the moderation result when the persistence receipt arrives out of order', () => {
  const own = [{ requestId: 'request', channelId: 'general', content: 'spam', status: 'rejected' }] as const;
  expect(updateReceipt([...own], 'request', { status: 'persisted', messageId: 'message' })[0]?.status).toBe('rejected');
});
