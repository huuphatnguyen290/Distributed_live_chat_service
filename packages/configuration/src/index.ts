import { z } from 'zod';

export const moderationSettings = {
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
};
