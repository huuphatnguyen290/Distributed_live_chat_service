import { randomUUID } from 'node:crypto';
import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { openChannelCatalog } from '@live-chat/nats-client/channel-catalog';
import { expect, it } from 'vitest';
import { readConfig } from './config.ts';
import { createGateway } from './server.ts';

it.runIf(process.env.RUN_NATS_TESTS === '1')('guards channel mutations and propagates current room policies across gateways', async () => {
  const busConfig = readBusConfig({ ...process.env, NATS_NAMESPACE: 'rooms_' + randomUUID().slice(0, 8) });
  const bus = await connectBus(busConfig);
  const catalog = await openChannelCatalog(bus, busConfig.NATS_REPLICAS);
  const token = 'test-channel-admin-token-with-32-characters';
  const config = readConfig({ JWT_SECRET: 'test-jwt-key-only-32-characters-minimum', CHANNEL_ADMIN_TOKEN: token });
  const first = createGateway(config, { logger: false, catalog });
  const second = createGateway(config, { logger: false, catalog });
  const headers = { authorization: 'Bearer ' + token };
  const payload = { id: 'release-party', name: 'Release Party', rateLimit: { rate: 10, burst: 15 } };
  try {
    await Promise.all([first.app.ready(), second.app.ready()]);
    expect((await first.app.inject({ method: 'POST', url: '/api/channels', payload })).statusCode).toBe(401);
    const created = await first.app.inject({ method: 'POST', url: '/api/channels', payload, headers });
    expect(created.statusCode).toBe(201);
    const revision = created.headers.etag as string;
    expect(revision).toMatch(/^"\d+"$/);
    await expect.poll(async () => (await second.app.inject('/channels')).json()).toContainEqual(
      expect.objectContaining({ id: payload.id, name: payload.name }),
    );
    const updated = await first.app.inject({
      method: 'PUT', url: '/api/channels/' + payload.id, headers: { ...headers, 'if-match': revision },
      payload: { name: 'Launch Watch', moderation: { action: 'block', phrases: ['nope'] } },
    });
    expect(updated.statusCode).toBe(200);
    expect((await first.app.inject({
      method: 'DELETE', url: '/api/channels/' + payload.id, headers: { ...headers, 'if-match': revision },
    })).statusCode).toBe(409);
    await expect.poll(async () => (await second.app.inject('/channels')).json()).toContainEqual(
      expect.objectContaining({ id: payload.id, name: 'Launch Watch' }),
    );
    expect((await first.app.inject({
      method: 'DELETE', url: '/api/channels/' + payload.id, headers: { ...headers, 'if-match': updated.headers.etag as string },
    })).statusCode).toBe(204);
    await expect.poll(async () => (await second.app.inject('/channels')).json()).not.toContainEqual(
      expect.objectContaining({ id: payload.id }),
    );
  } finally {
    await Promise.all([first.app.close(), second.app.close()]);
    await bus.manager.streams.delete(catalog.stream).catch(() => false);
    await bus.connection.close();
  }
}, 20000);
