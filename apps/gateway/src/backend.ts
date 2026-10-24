import type { ChatMessage, IngressMessage, ServerMessage } from '@live-chat/protocol';

export type RoomEvent =
  | { message: ChatMessage }
  | { message: Extract<ServerMessage, { type: 'MESSAGE_REJECTED' }>; userId: string };
export type RoomSubscription = { ready: Promise<void>; unsubscribe(): void };

export interface ChatBackend {
  submit(message: IngressMessage): Promise<'received' | 'persisted'>;
  subscribe(channelId: string, listener: (event: RoomEvent) => void): RoomSubscription;
}

export function localBackend(): ChatBackend {
  const listeners = new Map<string, (event: RoomEvent) => void>();
  let sequence = 0;
  return {
    async submit({ messageId, channelId, userId, username, content, timestamp }) {
      listeners.get(channelId)?.({
        message: { type: 'CHAT_MESSAGE', messageId, channelId, userId, username, content, timestamp, sequence: ++sequence },
      });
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
