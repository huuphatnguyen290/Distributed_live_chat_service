import { once } from 'node:events';
import { startWorker } from '@live-chat/chat-worker';
import { connectBus, provision, readBusConfig } from '@live-chat/nats-client';
import type { ServerMessage } from '@live-chat/protocol';
import { SignJWT } from 'jose';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { natsBackend } from './nats-backend.ts';
import { readConfig } from './config.ts';
import { createGateway } from './server.ts';

const run = process.env.RUN_NATS_TESTS === '1' ? it : it.skip;
const secret = 'distributed-test-secret-only-123456';

function client(url: string) {
  const ws = new WebSocket(url);
  const queue: ServerMessage[] = [];
  const events = new EventTarget();
  ws.on('message', (data) => {
    queue.push(JSON.parse(data.toString()) as ServerMessage);
    events.dispatchEvent(new Event('frame'));
  });
  return {
    ws,
    send(message: object) { ws.send(JSON.stringify(message)); },
    async next() {
      if (!queue.length) await once(events, 'frame', { signal: AbortSignal.timeout(5000) });
      return queue.shift()!;
    },
  };
}

run('delivers durable outcomes across gateways, deduplicates ingress and replays after reconnect', async () => {
  const busConfig = readBusConfig({ ...process.env, NATS_NAMESPACE: 'test_' + crypto.randomUUID().slice(0, 8) });
  const channelId = 'test-' + crypto.randomUUID();
  const [firstBroker, secondBroker = firstBroker] = busConfig.NATS_URLS;
  const [bus, gatewayBus1, gatewayBus2] = await Promise.all([
    connectBus(busConfig), connectBus({ ...busConfig, NATS_URLS: [firstBroker!] }),
    connectBus({ ...busConfig, NATS_URLS: [secondBroker!] }),
  ]);
  let otherChannel = channelId + '-other';
  while (bus.partition(otherChannel) !== bus.partition(channelId)) {
    otherChannel = 'other-' + crypto.randomUUID();
  }
  const config = readConfig({ JWT_SECRET: secret, CHANNEL_IDS: channelId + ',' + otherChannel });
  const first = createGateway(config, { logger: false, backend: natsBackend(gatewayBus1, busConfig) });
  const second = createGateway(config, { logger: false, backend: natsBackend(gatewayBus2, busConfig) });
  let worker: Awaited<ReturnType<typeof startWorker>> | undefined;
  try {
    await provision(bus, busConfig);
    const [url1, url2] = await Promise.all([first.app, second.app].map(async (app) =>
      (await app.listen({ host: '127.0.0.1', port: 0 })).replace('http', 'ws') + '/ws'));
    async function open(url: string, user: string, join = true) {
      const c = client(url);
      await once(c.ws, 'open');
      const token = await new SignJWT({ username: user, channels: user === 'sender' ? [channelId, otherChannel] : [channelId] })
        .setProtectedHeader({ alg: 'HS256' }).setSubject(user).setIssuer(config.JWT_ISSUER)
        .setAudience(config.JWT_AUDIENCE).setExpirationTime('10m').sign(new TextEncoder().encode(secret));
      c.send({ type: 'AUTHENTICATE', requestId: 'auth', token });
      expect(await c.next()).toMatchObject({ type: 'AUTHENTICATED' });
      if (join) {
        c.send({ type: 'JOIN_CHANNEL', requestId: 'join', channelId });
        expect(await c.next()).toMatchObject({ type: 'CHANNEL_JOINED' });
      }
      return c;
    }
    const sender = await open(url1!, 'sender');
    const viewer = await open(url2!, 'viewer');
    sender.send({ type: 'SEND_MESSAGE', requestId: 'first', channelId, content: 'First message' });
    const firstAck = await sender.next();
    expect(firstAck).toMatchObject({ type: 'MESSAGE_ACK', requestId: 'first', stage: 'persisted' });
    expect((await bus.manager.streams.info(bus.ingress)).state.messages).toBe(1);
    sender.send({ type: 'SEND_MESSAGE', requestId: 'first', channelId, content: 'First message' });
    expect(await sender.next()).toEqual(firstAck);
    expect((await bus.manager.streams.info(bus.ingress)).state.messages).toBe(1);
    worker = await startWorker(bus, [bus.partition(channelId)], ['blocked phrase'], 'block');
    const firstDelivery = await viewer.next();
    expect(firstDelivery).toMatchObject({ type: 'CHAT_MESSAGE', content: 'First message', userId: 'sender' });
    if (firstDelivery.type !== 'CHAT_MESSAGE') throw new Error('Expected a chat message');
    expect(firstAck).toEqual({
      type: 'MESSAGE_ACK', requestId: 'first', messageId: firstDelivery.messageId, stage: 'persisted',
    });
    expect(await sender.next()).toEqual(firstDelivery);
    expect((await bus.manager.streams.info(bus.outcomes)).config.num_replicas).toBe(busConfig.NATS_REPLICAS);

    const disconnected = once(viewer.ws, 'close');
    viewer.ws.close();
    await disconnected;
    sender.send({ type: 'JOIN_CHANNEL', requestId: 'join-other', channelId: otherChannel });
    expect(await sender.next()).toMatchObject({ type: 'CHANNEL_JOINED', channelId: otherChannel });
    sender.send({ type: 'SEND_MESSAGE', requestId: 'other', channelId: otherChannel, content: 'A separate room' });
    expect([await sender.next(), await sender.next()]).toContainEqual(expect.objectContaining({ type: 'CHAT_MESSAGE', channelId: otherChannel }));
    sender.send({ type: 'SEND_MESSAGE', requestId: 'second', channelId, content: 'While viewer was away' });
    expect([await sender.next(), await sender.next()]).toContainEqual(expect.objectContaining({ type: 'CHAT_MESSAGE', content: 'While viewer was away' }));
    const resumed = await open(url2!, 'viewer', false);
    resumed.send({ type: 'RESUME_SESSION', requestId: 'resume', channels: [{ channelId, afterSequence: firstDelivery.sequence }] });
    expect(await resumed.next()).toMatchObject({ type: 'CHAT_MESSAGE', content: 'While viewer was away' });
    expect(await resumed.next()).toMatchObject({ type: 'SESSION_RESUMED' });

    sender.send({ type: 'SEND_MESSAGE', requestId: 'blocked', channelId, content: 'a blocked phrase' });
    expect([await sender.next(), await sender.next()]).toContainEqual(expect.objectContaining({ type: 'MESSAGE_REJECTED' }));
    sender.send({ type: 'SEND_MESSAGE', requestId: 'last', channelId, content: 'Visible after the rejected message' });
    expect(await resumed.next()).toMatchObject({ type: 'CHAT_MESSAGE', content: 'Visible after the rejected message' });
    expect((await bus.manager.streams.info(bus.outcomes)).cluster?.replicas?.length ?? 0).toBe(busConfig.NATS_REPLICAS - 1);
  } finally {
    await Promise.all([first.app.close(), second.app.close()]);
    await worker?.stop();
    for (const stream of [bus.ingress, bus.outcomes, bus.deadLetters]) {
      await bus.manager.streams.delete(stream).catch(() => false);
    }
    await Promise.all([bus.connection.close(), gatewayBus1.connection.close(), gatewayBus2.connection.close()]);
  }
}, 30_000);
