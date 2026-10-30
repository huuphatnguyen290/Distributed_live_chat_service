import { TokenBucket } from '@live-chat/rate-limiter';
import type { ChatBackend, RoomEvent, RoomSubscription } from './backend.ts';
import type { GatewayConfig } from './config.ts';

type Room<Member> = {
  id: string;
  name: string;
  createdAt: number;
  viewers: Set<Member>;
  limit: TokenBucket;
  subscription: RoomSubscription | undefined;
};

export function createRooms<Member>(
  config: GatewayConfig,
  backend: ChatBackend,
  broadcast: (channelId: string, viewers: Set<Member>, event: RoomEvent) => void,
) {
  const rooms = new Map<string, Room<Member>>();
  for (const id of config.CHANNEL_IDS) {
    rooms.set(id, {
      id, name: id, createdAt: Date.now(), viewers: new Set(),
      limit: new TokenBucket(config.CHANNEL_SEND_RATE, config.CHANNEL_SEND_BURST),
      subscription: undefined,
    });
  }
  return {
    get: (id: string) => rooms.get(id),
    list: () => Array.from(rooms.values(), ({ id, name, createdAt, viewers }) => ({
      id, name, createdAt, viewers: viewers.size,
    })),
    async join(room: Room<Member>, member: Member) {
      room.subscription ??= backend.subscribe(room.id, (event) => broadcast(room.id, room.viewers, event));
      room.viewers.add(member);
      await room.subscription.ready;
    },
    leave(room: Room<Member>, member: Member) {
      room.viewers.delete(member);
      if (room.viewers.size === 0) {
        room.subscription?.unsubscribe();
        room.subscription = undefined;
      }
    },
  };
}
