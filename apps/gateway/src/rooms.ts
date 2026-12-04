import { TokenBucket } from '@live-chat/rate-limiter';
import type { ChannelPolicy } from '@live-chat/nats-client/channel-catalog';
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
  loadDefaults = true,
) {
  const rooms = new Map<string, Room<Member>>();
  function upsert({ id, name, createdAt, rateLimit }: ChannelPolicy) {
    const rate = rateLimit?.rate ?? config.CHANNEL_SEND_RATE;
    const burst = rateLimit?.burst ?? config.CHANNEL_SEND_BURST;
    const room = rooms.get(id);
    if (room) {
      room.name = name;
      if (room.limit.rate !== rate || room.limit.capacity !== burst) room.limit = new TokenBucket(rate, burst);
      return;
    }
    rooms.set(id, {
      id, name, createdAt, viewers: new Set(), limit: new TokenBucket(rate, burst),
      subscription: undefined,
    });
  }
  if (loadDefaults) for (const id of config.CHANNEL_IDS) upsert({ id, name: id, createdAt: Date.now() });
  return {
    upsert,
    remove(id: string) {
      const room = rooms.get(id);
      if (!room) return [];
      rooms.delete(id);
      room.subscription?.unsubscribe();
      return [...room.viewers];
    },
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
