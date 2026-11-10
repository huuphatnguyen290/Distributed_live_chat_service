import { once } from 'node:events';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, expect, it } from 'vitest';
import WebSocket from 'ws';
import { readConfig } from './config.ts';
import { createGateway } from './server.ts';

const secret = 'integration-test-key-repeated-12345';
const config = readConfig({ JWT_SECRET: secret, SEND_BURST: '2', SEND_RATE: '1' });
let gateway: ReturnType<typeof createGateway>;
let url: string;
let clients: WebSocket[];

beforeEach(async () => {
  gateway = createGateway(config, { logger: false });
  url = (await gateway.app.listen({ host: '127.0.0.1', port: 0 })).replace('http', 'ws') + '/ws';
  clients = [];
});

afterEach(async () => {
  for (const socket of clients) socket.terminate();
  await gateway.app.close();
});

async function open() {
  const socket = new WebSocket(url);
  clients.push(socket);
  await once(socket, 'open');
  return socket;
}

async function token(expired = false) {
  return new SignJWT({ username: 'Ryan', channels: ['general'] })
    .setProtectedHeader({ alg: 'HS256' }).setSubject('user-1').setIssuer(config.JWT_ISSUER)
    .setAudience(config.JWT_AUDIENCE).setExpirationTime(expired ? '0s' : '10m')
    .sign(new TextEncoder().encode(secret));
}

async function frames(socket: WebSocket, type: string, fields = {}, count = 1) {
  const received: unknown[] = [];
  const complete = new EventTarget();
  function onMessage(data: Buffer) {
    received.push(JSON.parse(data.toString()));
    if (received.length === count) complete.dispatchEvent(new Event('done'));
  }
  socket.on('message', onMessage);
  try {
    const done = once(complete, 'done', { signal: AbortSignal.timeout(1500) });
    socket.send(JSON.stringify({ type, requestId: 'request', ...fields }));
    await done;
    return received;
  } finally {
    socket.off('message', onMessage);
  }
}

it('fans out verified identities and removes viewers on leave', async () => {
  const sender = await open();
  const viewer = await open();
  for (const socket of [sender, viewer]) {
    expect(await frames(socket, 'AUTHENTICATE', { token: await token() })).toMatchObject([{ type: 'AUTHENTICATED' }]);
    expect(await frames(socket, 'JOIN_CHANNEL', { channelId: 'general' })).toMatchObject([{ type: 'CHANNEL_JOINED' }]);
  }
  const viewing = once(viewer, 'message', { signal: AbortSignal.timeout(1500) });
  expect(await frames(sender, 'SEND_MESSAGE', { channelId: 'general', content: 'Hi' }, 2)).toContainEqual(
    expect.objectContaining({ type: 'MESSAGE_ACK', stage: 'received' }),
  );
  expect(JSON.parse((await viewing)[0].toString())).toMatchObject({
    type: 'CHAT_MESSAGE', username: 'Ryan', userId: 'user-1', sequence: 1,
  });
  expect(await frames(viewer, 'LEAVE_CHANNEL', { channelId: 'general' })).toMatchObject([{ type: 'CHANNEL_LEFT' }]);
  expect((await gateway.app.inject('/channels')).json()).toMatchObject([{ id: 'general', viewers: 1 }, { id: 'gaming', viewers: 0 }]);
});

it('requires a valid session, an authorized room, and membership before sending', async () => {
  const socket = await open();
  expect(await frames(socket, 'JOIN_CHANNEL', { channelId: 'general' })).toMatchObject([{ code: 'AUTH_REQUIRED' }]);
  expect(await frames(socket, 'AUTHENTICATE', { token: await token(true) })).toMatchObject([{ code: 'INVALID_TOKEN' }]);
  await frames(socket, 'AUTHENTICATE', { token: await token() });
  expect(await frames(socket, 'JOIN_CHANNEL', { channelId: 'gaming' })).toMatchObject([{ code: 'CHANNEL_FORBIDDEN' }]);
  expect(await frames(socket, 'SEND_MESSAGE', { channelId: 'general', content: 'Hi' })).toMatchObject([{ code: 'JOIN_REQUIRED' }]);
  await frames(socket, 'JOIN_CHANNEL', { channelId: 'general' });
  for (let i = 0; i < 2; i++) await frames(socket, 'SEND_MESSAGE', { channelId: 'general', content: 'Hi' }, 2);
  expect(await frames(socket, 'SEND_MESSAGE', { channelId: 'general', content: 'Hi' })).toMatchObject([{ code: 'RATE_LIMITED' }]);
});

it('rejects unlisted browser origins', async () => {
  const socket = new WebSocket(url, { origin: 'https://example.org' });
  const [error] = await once(socket, 'error');
  expect(error).toHaveProperty('message', 'Unexpected server response: 403');
});

it('returns a moderation decision for a blocked message', async () => {
  const socket = await open();
  await frames(socket, 'AUTHENTICATE', { token: await token() });
  await frames(socket, 'JOIN_CHANNEL', { channelId: 'general' });
  const responses = await frames(socket, 'SEND_MESSAGE', { channelId: 'general', content: 'Here is a SPAM LINK' }, 2);
  expect(responses).toContainEqual(expect.objectContaining({ type: 'MESSAGE_REJECTED', code: 'MODERATION_BLOCKED' }));
  expect(responses).toContainEqual(expect.objectContaining({ type: 'MESSAGE_ACK' }));
});

it('distinguishes process health from readiness to accept chat', async () => {
  let ready = false;
  const service = createGateway(config, { logger: false, ready: () => ready });
  try {
    expect((await service.app.inject('/healthz')).statusCode).toBe(200);
    expect((await service.app.inject('/readyz')).statusCode).toBe(503);
    ready = true;
    expect((await service.app.inject('/readyz')).statusCode).toBe(200);
  } finally {
    await service.app.close();
  }
});

it('disconnects a socket when the next frame would exceed the outbound byte budget', async () => {
  const service = createGateway(readConfig({
    JWT_SECRET: secret, MAX_BUFFERED_BYTES: '512', METRICS_ENABLED: 'true',
  }), { logger: false });
  let socket: WebSocket | undefined;
  try {
    const endpoint = (await service.app.listen({ host: '127.0.0.1', port: 0 })).replace('http', 'ws') + '/ws';
    socket = new WebSocket(endpoint);
    await once(socket, 'open');
    await frames(socket, 'AUTHENTICATE', { token: await token() });
    await frames(socket, 'JOIN_CHANNEL', { channelId: 'general' });

    const closed = once(socket, 'close', { signal: AbortSignal.timeout(1500) });
    socket.send(JSON.stringify({
      type: 'SEND_MESSAGE', requestId: 'over-budget', channelId: 'general', content: 'x'.repeat(600),
    }));
    await closed;

    const metrics = await service.app.inject('/metrics');
    expect(metrics.body).toMatch(/^chat_websocket_slow_disconnects_total 1$/m);
    expect(metrics.body).toMatch(/^chat_gateway_deliveries_total 0$/m);
  } finally {
    socket?.terminate();
    await service.app.close();
  }
});

it.each([false, true])('uses edge-provided client addresses only with explicit trust (%s)', async (trusted) => {
  const service = createGateway(readConfig({
    JWT_SECRET: secret, MAX_CONNECTIONS_PER_IP: '1', TRUST_EDGE_PROXY: String(trusted),
  }), { logger: false });
  try {
    const endpoint = (await service.app.listen({ host: '127.0.0.1', port: 0 })).replace('http', 'ws') + '/ws';
    const first = new WebSocket(endpoint, { headers: { 'X-Real-IP': '192.0.2.1' } });
    await once(first, 'open');
    const second = new WebSocket(endpoint, { headers: { 'X-Real-IP': '192.0.2.2' } });
    if (trusted) await once(second, 'open');
    else expect((await once(second, 'error'))[0]).toHaveProperty('message', 'Unexpected server response: 503');
  } finally {
    await service.app.close();
  }
});
