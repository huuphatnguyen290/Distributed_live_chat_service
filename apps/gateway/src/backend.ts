import type { ChatMessage, IngressMessage, ServerMessage } from '@live-chat/protocol';
import type { ModerationResult } from '@live-chat/aho-corasick';

export type RoomEvent =
  | { message: ChatMessage }
  | { message: Extract<ServerMessage, { type: 'MESSAGE_REJECTED' }>; userId: string };
export type RoomSubscription = { ready: Promise<void>; unsubscribe(): void };

export interface ChatBackend {
  submit(message: IngressMessage): Promise<'received' | 'persisted'>;
  subscribe(channelId: string, listener: (event: RoomEvent) => void): RoomSubscription;
}

export function localBackend(moderate: (content: string) => ModerationResult): ChatBackend {
  const listeners = new Map<string, (event: RoomEvent) => void>();
  let sequence = 0;
  return {
    async submit({ messageId, requestId, channelId, userId, username, content, timestamp }) {
      const listener = listeners.get(channelId);
      const decision = moderate(content);
      if (decision.status === 'blocked') {
        listener?.({ userId, message: { type: 'MESSAGE_REJECTED', requestId, messageId, code: 'MODERATION_BLOCKED' } });
      } else {
        listener?.({
          message: {
            type: 'CHAT_MESSAGE', messageId, channelId, userId, username, content: decision.content, timestamp,
            sequence: ++sequence,
          },
        });
      }
      return 'received';
    },
    subscribe(channelId, listener) {
      listeners.set(channelId, listener);
      return {
        ready: Promise.resolve(),
        unsubscribe: () => listeners.delete(channelId),
      };
    },
  };
}
