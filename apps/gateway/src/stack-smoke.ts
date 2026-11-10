import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServerMessage } from '@live-chat/protocol';
import { SignJWT } from 'jose';
import WebSocket from 'ws';
import { readConfig } from './config.ts';

const config = readConfig();
const edge = new URL(process.env.STACK_URL ?? 'http://127.0.0.1:8088');
const endpoint = new URL('/ws', edge);
endpoint.protocol = edge.protocol === 'https:' ? 'wss:' : 'ws:';
const prometheus = new URL(process.env.STACK_PROMETHEUS_URL ?? 'http://127.0.0.1:9090');
const grafana = new URL(process.env.STACK_GRAFANA_URL ?? 'http://127.0.0.1:3000');
const channelId = config.CHANNEL_IDS[0]!;
const sockets: WebSocket[] = [];

async function until<T>(read: () => Promise<T>, valid: (value: T) => boolean, label: string) {
  const deadline = Date.now() + 25000;
  for (;;) {
    const value = await read().catch(() => undefined);
    if (value !== undefined && valid(value)) return value;
    assert(Date.now() < deadline, 'Timed out waiting for ' + label);
    await delay(250);
  }
}

function receive(socket: WebSocket, type: ServerMessage['type']) {
  return new Promise<ServerMessage>((resolve, reject) => {
    const timeout = setTimeout(() => {
      socket.off('message', handle);
      reject(new Error('No ' + type + ' frame received'));
    }, 10000);
    function handle(data: Buffer) {
      const message = JSON.parse(data.toString()) as ServerMessage;
      if (message.type !== type && message.type !== 'ERROR') return;
      clearTimeout(timeout);
      socket.off('message', handle);
      if (message.type === 'ERROR') reject(new Error(message.code));
      else resolve(message);
    }
    socket.on('message', handle);
  });
}

async function join(username: string, room = channelId) {
  const token = await new SignJWT({ username, channels: [room] }).setProtectedHeader({ alg: 'HS256' })
    .setIssuer(config.JWT_ISSUER).setAudience(config.JWT_AUDIENCE).setSubject('smoke-' + crypto.randomUUID())
    .setExpirationTime('3m').sign(new TextEncoder().encode(config.JWT_SECRET));
  const socket = new WebSocket(endpoint, { origin: edge.origin, handshakeTimeout: 8000 });
  sockets.push(socket);
  await once(socket, 'open', { signal: AbortSignal.timeout(8500) });
  let response = receive(socket, 'AUTHENTICATED');
  socket.send(JSON.stringify({ type: 'AUTHENTICATE', requestId: 'auth', token }));
  await response;
  response = receive(socket, 'CHANNEL_JOINED');
  socket.send(JSON.stringify({ type: 'JOIN_CHANNEL', requestId: 'join', channelId: room }));
  await response;
  return socket;
}

try {
  const status = await fetch(edge);
  assert(status.ok && (await status.text()).includes('Live Chat'), 'Dashboard HTML was not served');
  const [sender, viewer] = [await join('Compose Alice'), await join('Compose Bob')];
  const delivery = receive(viewer, 'CHAT_MESSAGE');
  const acknowledgment = receive(sender, 'MESSAGE_ACK');
  sender.send(JSON.stringify({ type: 'SEND_MESSAGE', requestId: crypto.randomUUID(), channelId, content: 'Compose smoke test' }));
  const [seen, ack] = await Promise.all([delivery, acknowledgment]);
  assert(seen.type === 'CHAT_MESSAGE' && ack.type === 'MESSAGE_ACK' && ack.stage === 'persisted');
  assert.equal(seen.content, 'Compose smoke test');
  assert.equal(seen.messageId, ack.messageId);

  await until(async () => {
    const response = await fetch(new URL('/api/overview', edge), { signal: AbortSignal.timeout(2000) });
    return response.json() as Promise<{
      gateways: Array<{ up: boolean; connections: number }>;
      brokers: Array<{ up: boolean }>;
      workers: Array<{ up: boolean }>;
    }>;
  }, (snapshot) =>
    snapshot.gateways.filter(({ up }) => up).length === 3 &&
    snapshot.gateways.filter(({ connections }) => connections > 0).length >= 2 &&
    snapshot.brokers.filter(({ up }) => up).length >= 4 &&
    snapshot.workers.filter(({ up }) => up).length >= 4, 'live gateway, broker, and worker status');

  const query = new URL('/api/v1/query', prometheus);
  query.searchParams.set('query', 'sum(up{job="gateways"})');
  await until(async () => {
    const response = await fetch(query, { signal: AbortSignal.timeout(2000) });
    return response.json() as Promise<{ data: { result: Array<{ value: [number, string] }> } }>;
  }, (result) => result.data.result[0]?.value[1] === '3', 'Prometheus gateway scrapes');

  if (process.env.GRAFANA_ADMIN_PASSWORD) {
    const authorization = 'Basic ' + Buffer.from('admin:' + process.env.GRAFANA_ADMIN_PASSWORD).toString('base64');
    await until(() => fetch(new URL('/api/dashboards/uid/live-chat', grafana), {
      headers: { authorization }, signal: AbortSignal.timeout(3000),
    }), (response) => response.ok, 'the provisioned Grafana dashboard');
  }
  if (process.env.CHANNEL_ADMIN_TOKEN) {
    const room = 'smoke-' + crypto.randomUUID();
    const root = new URL('/api/channels', edge);
    const authorization = 'Bearer ' + process.env.CHANNEL_ADMIN_TOKEN;
    const created = await fetch(root, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({ id: room, name: 'Moderated room', moderation: { action: 'block', phrases: ['compose blocked phrase'] } }),
    });
    assert.equal(created.status, 201);
    try {
      await until(async () => {
        const response = await fetch(new URL('/api/overview', edge), { signal: AbortSignal.timeout(2000) });
        return response.json() as Promise<{ channels: Array<{ id: string }> }>;
      }, (snapshot) => snapshot.channels.some(({ id }) => id === room), 'the new channel in operations');
      const client = await join('Moderation smoke', room);
      const rejection = receive(client, 'MESSAGE_REJECTED');
      client.send(JSON.stringify({
        type: 'SEND_MESSAGE', requestId: crypto.randomUUID(), channelId: room, content: 'A compose blocked phrase',
      }));
      assert.equal((await rejection).type, 'MESSAGE_REJECTED');
      await until(async () => {
        const response = await fetch(new URL('/api/overview', edge), { signal: AbortSignal.timeout(2000) });
        return response.json() as Promise<{ channels: Array<{ id: string; accepted: number; rejected: number }> }>;
      }, (snapshot) => snapshot.channels.some(({ id, accepted, rejected }) => id === room && accepted === 0 && rejected === 1),
      'durable rejected-message totals');
    } finally {
      const removed = await fetch(new URL('/api/channels/' + room, edge), {
        method: 'DELETE', headers: { authorization, 'if-match': created.headers.get('etag')! },
      });
      assert.equal(removed.status, 204);
    }
  }
  console.log('Verified dashboard HTML, cross-gateway WebSocket delivery, live operations, and monitoring.');
} finally {
  for (const socket of sockets) socket.terminate();
}
