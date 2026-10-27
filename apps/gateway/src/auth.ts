import { channelIdSchema } from '@live-chat/protocol';
import { jwtVerify } from 'jose';
import { z } from 'zod';
import type { GatewayConfig } from './config.ts';

const claims = z.object({
  sub: z.string().min(1).max(128),
  username: z.string().trim().min(1).max(80),
  channels: z.union([z.literal('*'), z.array(channelIdSchema).max(128)]),
  exp: z.number().int().positive(),
});

export type Identity = {
  userId: string;
  username: string;
  channels: '*' | Set<string>;
  expiresAt: number;
};

export function createAuthenticator(config: GatewayConfig) {
  const key = new TextEncoder().encode(config.JWT_SECRET);
  return async function authenticate(token: string): Promise<Identity | undefined> {
    try {
      const { payload } = await jwtVerify(token, key, {
        algorithms: ['HS256'],
        issuer: config.JWT_ISSUER,
        audience: config.JWT_AUDIENCE,
        requiredClaims: ['exp', 'sub'],
      });
      const parsed = claims.parse(payload);
      return {
        userId: parsed.sub,
        username: parsed.username,
        channels: parsed.channels === '*' ? '*' : new Set(parsed.channels),
        expiresAt: parsed.exp * 1000,
      };
    } catch {
      return;
    }
  };
}
