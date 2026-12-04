import { timingSafeEqual } from 'node:crypto';
import {
  ChannelConflictError, ChannelNotFoundError, channelPolicyInputSchema,
} from '@live-chat/nats-client/channel-catalog';
import type { ChannelCatalog } from '@live-chat/nats-client/channel-catalog';
import { channelIdSchema } from '@live-chat/protocol';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

function mutationRevision(request: FastifyRequest) {
  const header = request.headers['if-match'];
  const candidate = typeof header === 'string' ? /^"(\d+)"$/.exec(header)?.[1] : undefined;
  const revision = Number(candidate);
  return Number.isSafeInteger(revision) && revision > 0 ? revision : undefined;
}

function conflict(error: unknown, reply: FastifyReply) {
  if (error instanceof ChannelConflictError) return reply.code(409).send({ code: 'CHANNEL_CONFLICT' });
  if (error instanceof ChannelNotFoundError) return reply.code(404).send({ code: 'UNKNOWN_CHANNEL' });
  throw error;
}

export function registerChannelAdmin(app: FastifyInstance, catalog: ChannelCatalog, secret: string) {
  const expected = Buffer.from('Bearer ' + secret);
  async function authorize(request: FastifyRequest, reply: FastifyReply) {
    const supplied = Buffer.from(request.headers.authorization ?? '');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return reply.code(401).header('www-authenticate', 'Bearer').send({ code: 'AUTH_REQUIRED' });
    }
  }
  const options = { onRequest: authorize, bodyLimit: 16 * 1024 };
  app.get('/api/channels', options, async () => catalog.list());
  app.post('/api/channels', options, async (request, reply) => {
    const input = channelPolicyInputSchema.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ code: 'INVALID_CHANNEL_POLICY' });
    try {
      const record = await catalog.create(input.data);
      return reply.code(201).header('etag', '"' + record.revision + '"').send(record);
    } catch (error) {
      return conflict(error, reply);
    }
  });
  app.put<{ Params: { id: string } }>('/api/channels/:id', options, async (request, reply) => {
    const id = channelIdSchema.safeParse(request.params.id);
    const revision = mutationRevision(request);
    if (!revision) return reply.code(428).send({ code: 'CHANNEL_REVISION_REQUIRED' });
    const body = request.body;
    if (!id.success || !body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ code: 'INVALID_CHANNEL_POLICY' });
    }
    if ('id' in body && body.id !== id.data) return reply.code(409).send({ code: 'CHANNEL_CONFLICT' });
    const input = channelPolicyInputSchema.safeParse({ ...body, id: id.data });
    if (!input.success) return reply.code(400).send({ code: 'INVALID_CHANNEL_POLICY' });
    try {
      const record = await catalog.update(id.data, revision, input.data);
      return reply.header('etag', '"' + record.revision + '"').send(record);
    } catch (error) {
      return conflict(error, reply);
    }
  });
  app.delete<{ Params: { id: string } }>('/api/channels/:id', options, async (request, reply) => {
    const id = channelIdSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ code: 'INVALID_CHANNEL' });
    const revision = mutationRevision(request);
    if (!revision) return reply.code(428).send({ code: 'CHANNEL_REVISION_REQUIRED' });
    try {
      await catalog.delete(id.data, revision);
      return reply.code(204).send();
    } catch (error) {
      return conflict(error, reply);
    }
  });
}
