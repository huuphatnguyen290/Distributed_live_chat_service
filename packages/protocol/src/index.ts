import { z } from 'zod';

export const MAX_CONTENT_BYTES = 1024;
export const MAX_FRAME_BYTES = 8192;

const requestId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const channelIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const sequence = z.number().int().nonnegative();
const content = z.string().max(MAX_CONTENT_BYTES).refine(
  (value) => value.trim().length > 0 && new TextEncoder().encode(value).length <= MAX_CONTENT_BYTES,
);

const clientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('AUTHENTICATE'), requestId, token: z.string().min(1).max(4096) }),
  z.strictObject({ type: z.literal('JOIN_CHANNEL'), requestId, channelId: channelIdSchema }),
  z.strictObject({ type: z.literal('LEAVE_CHANNEL'), requestId, channelId: channelIdSchema }),
  z.strictObject({ type: z.literal('SEND_MESSAGE'), requestId, channelId: channelIdSchema, content }),
  z.strictObject({
    type: z.literal('RESUME_SESSION'),
    requestId,
    channels: z.array(z.strictObject({ channelId: channelIdSchema, afterSequence: sequence })).min(1).max(32),
  }),
  z.strictObject({ type: z.literal('PING'), requestId }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;

export function parseClientMessage(frame: string): ClientMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    return;
  }
  return clientMessageSchema.safeParse(value).data;
}

export const ingressSchema = z.strictObject({
  messageId: z.uuid(),
  requestId,
  channelId: channelIdSchema,
  userId: z.string().min(1).max(128),
  username: z.string().trim().min(1).max(80),
  content,
  timestamp: sequence,
});

export type IngressMessage = z.infer<typeof ingressSchema>;
export type ChatMessage = Omit<IngressMessage, 'requestId'> & { type: 'CHAT_MESSAGE'; sequence: number };

export type ServerMessage =
  | ChatMessage
  | { type: 'AUTHENTICATED'; requestId: string; userId: string; username: string }
  | { type: 'CHANNEL_JOINED' | 'CHANNEL_LEFT'; requestId: string; channelId: string }
  | { type: 'SESSION_RESUMED' | 'PONG'; requestId: string }
  | { type: 'MESSAGE_ACK'; requestId: string; messageId: string; stage: 'received' | 'persisted' }
  | { type: 'MESSAGE_REJECTED'; requestId: string; messageId: string; code: 'MODERATION_BLOCKED' }
  | { type: 'ERROR'; requestId?: string; code: string };
