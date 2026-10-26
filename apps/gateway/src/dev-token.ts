import { channelIdSchema } from '@live-chat/protocol';
import { SignJWT } from 'jose';
import { readConfig } from './config.ts';

const config = readConfig();
const [subject, username, ...requested] = process.argv.slice(2);
const channels = requested.length ? requested : ['general'];
if (!subject || subject.length > 128 || !username?.trim() || username.length > 80 || channels.length > 128 ||
    channels.some((id) => !channelIdSchema.safeParse(id).success || !config.CHANNEL_IDS.includes(id))) {
  throw new Error('Usage: pnpm token <user-id> <display-name> [channel-id ...]');
}

const token = await new SignJWT({ username, channels }).setProtectedHeader({ alg: 'HS256' })
  .setIssuer(config.JWT_ISSUER).setAudience(config.JWT_AUDIENCE).setSubject(subject)
  .setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(config.JWT_SECRET));
console.log(token);
