import { channelIdSchema } from '@live-chat/protocol';
import { z } from 'zod';

const positiveInt = z.coerce.number().int().positive();

const configSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(8080),
  JWT_SECRET: z.string().min(32),
  JWT_ISSUER: z.string().min(1).default('live-chat'),
  JWT_AUDIENCE: z.string().min(1).default('live-chat-websocket'),
  CHANNEL_IDS: z.string().default('general,gaming').transform((v) => v.split(',').map((id) => id.trim()))
    .pipe(z.array(channelIdSchema).min(1).max(10000)),
  WS_ORIGINS: z.string().default('http://localhost:8080,http://127.0.0.1:8080')
    .transform((v) => v.split(',').map((origin) => origin.trim()).filter(Boolean)),
  MAX_CONNECTIONS: positiveInt.default(15000),
  MAX_CONNECTIONS_PER_IP: positiveInt.default(100),
  MAX_CHANNELS_PER_CONNECTION: positiveInt.max(32).default(8),
  MAX_BUFFERED_BYTES: positiveInt.default(131072),
  HEARTBEAT_MS: positiveInt.default(15000),
  AUTH_TIMEOUT_MS: positiveInt.default(5000),
  SEND_RATE: positiveInt.default(5),
  SEND_BURST: positiveInt.default(10),
  CHANNEL_SEND_RATE: positiveInt.default(300),
  CHANNEL_SEND_BURST: positiveInt.default(600),
  MODERATION_ACTION: z.enum(['block', 'replace', 'flag']).default('block'),
  MODERATION_PHRASES: z.string().default('["spam link","fake giveaway","buy followers","scam offer","blocked phrase"]')
    .transform((text, ctx): unknown => {
      try {
        return JSON.parse(text);
      } catch {
        ctx.addIssue({ code: 'custom', message: 'Expected a JSON array' });
        return z.NEVER;
      }
    }).pipe(z.array(z.string().trim().min(1).max(1024)).max(50000)),
});

export type GatewayConfig = z.infer<typeof configSchema>;

export function readConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new Error('Invalid gateway configuration: ' + result.error.issues.map((issue) => issue.path.join('.')).join(', '));
  }
  return result.data;
}
