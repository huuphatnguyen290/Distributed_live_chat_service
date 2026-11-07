import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { createHistogram } from 'node:perf_hooks';
import type { Duplex } from 'node:stream';
import { compileModeration } from '@live-chat/aho-corasick';
import { followChannels } from '@live-chat/nats-client/channel-catalog';
import type { ChannelCatalog } from '@live-chat/nats-client/channel-catalog';
import { MAX_CONTENT_BYTES, MAX_FRAME_BYTES, parseClientMessage } from '@live-chat/protocol';
import type { ClientMessage, ServerMessage } from '@live-chat/protocol';
import { TokenBucket, takeFrom } from '@live-chat/rate-limiter';
import Fastify from 'fastify';
import WebSocket, { WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { createAuthenticator } from './auth.ts';
import type { Identity } from './auth.ts';
import { localBackend } from './backend.ts';
import type { ChatBackend, RoomEvent } from './backend.ts';
import { registerChannelAdmin } from './channel-admin.ts';
import type { GatewayConfig } from './config.ts';
import { createRooms } from './rooms.ts';

type Connection = {
  socket: WebSocket;
  identity?: Identity;
  channels: Set<string>;
  cursors: Map<string, number>;
  replaying: Map<string, RoomEvent[]>;
  replayBytes: number;
  frames: TokenBucket;
  sends: TokenBucket;
  alive: boolean;
};

function rejectUpgrade(socket: Duplex, status: string) {
  socket.on('error', () => socket.destroy());
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

function requestMessageId(userId: string, channelId: string, requestId: string): string {
  const hash = createHash('sha256').update(JSON.stringify([userId, channelId, requestId])).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '8' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

export function createGateway(
  config: GatewayConfig,
  { logger = true, ready = () => true, catalog, backend = localBackend(compileModeration(config.MODERATION_PHRASES, config.MODERATION_ACTION, MAX_CONTENT_BYTES)) }:
    { logger?: boolean; ready?: () => boolean; catalog?: ChannelCatalog; backend?: ChatBackend } = {},
) {
  const app = Fastify({ logger });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const sockets = new Set<Connection>();
  const perIp = new Map<string, number>();
  const perUser = new Map<string, TokenBucket>();
  const origins = new Set(config.WS_ORIGINS);
  const authenticate = createAuthenticator(config);
  const counters = { ingress: 0, persisted: 0, deliveries: 0, slow: 0 };
  const latency = createHistogram();
  const delayBuckets = [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.15, 0.25, 0.5, 1];
  const delayCounts = new Uint32Array(delayBuckets.length + 1);
  let delaySum = 0;
  let closing = false;
  let catalogReady = !catalog;
  let catalogueWatch: Awaited<ReturnType<typeof followChannels>> | undefined;
  const available = () => ready() && catalogReady && !closing;

  function send(connection: Connection, frame: string) {
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    if (connection.socket.bufferedAmount + Buffer.byteLength(frame) > config.MAX_BUFFERED_BYTES) {
      counters.slow++;
      connection.socket.terminate();
      return;
    }
    connection.socket.send(frame);
    return true;
  }

  function deliver(connection: Connection, channelId: string, event: RoomEvent, frame: string) {
    if (event.message.type === 'CHAT_MESSAGE') {
      if (event.message.sequence <= (connection.cursors.get(channelId) ?? 0)) return;
      connection.cursors.set(channelId, event.message.sequence);
    }
    if (send(connection, frame) && event.message.type === 'CHAT_MESSAGE') counters.deliveries++;
  }

  const rooms = createRooms<Connection>(config, backend, (channelId, viewers, event) => {
    const frame = JSON.stringify(event.message);
    const now = Date.now();
    const before = counters.deliveries;
    for (const viewer of viewers) {
      if (!viewer.identity || viewer.identity.expiresAt <= now ||
        ('userId' in event && event.userId !== viewer.identity.userId)) continue;
      const replaying = viewer.replaying.get(channelId);
      if (replaying) {
        viewer.replayBytes += Buffer.byteLength(frame);
        if (viewer.replayBytes > config.MAX_BUFFERED_BYTES) viewer.socket.terminate();
        else replaying.push(event);
      } else {
        deliver(viewer, channelId, event, frame);
      }
    }
    if (config.METRICS_ENABLED && event.message.type === 'CHAT_MESSAGE' && counters.deliveries > before) {
      const milliseconds = Math.max(0, now - event.message.timestamp);
      const seconds = milliseconds / 1000;
      latency.record(Math.max(1, milliseconds * 1_000_000));
      delaySum += seconds;
      const bucket = delayBuckets.findIndex((limit) => seconds <= limit);
      delayCounts[bucket < 0 ? delayBuckets.length : bucket]!++;
    }
  }, !catalog);

  function reply(connection: Connection, message: ServerMessage) {
    send(connection, JSON.stringify(message));
  }

  function leave(connection: Connection, channelId: string) {
    connection.channels.delete(channelId);
    connection.cursors.delete(channelId);
    connection.replaying.delete(channelId);
    const room = rooms.get(channelId);
    if (room) rooms.leave(room, connection);
  }

  async function resume(connection: Connection, identity: Identity, message: Extract<ClientMessage, { type: 'RESUME_SESSION' }>) {
    const replay = backend.replay;
    if (!replay) return 'REPLAY_UNAVAILABLE';
    const requested = new Set(message.channels.map(({ channelId }) => channelId));
    if (requested.size !== message.channels.length) return 'DUPLICATE_CHANNEL';
    if (connection.channels.size + requested.size > config.MAX_CHANNELS_PER_CONNECTION) return 'CHANNEL_LIMIT';
    const selections = message.channels.map(({ channelId, afterSequence }) => ({
      channelId, afterSequence, room: rooms.get(channelId),
    }));
    for (const { channelId, room } of selections) {
      if (!room) return 'UNKNOWN_CHANNEL';
      if (identity.channels !== '*' && !identity.channels.has(channelId)) return 'CHANNEL_FORBIDDEN';
      if (connection.channels.has(channelId)) return 'ALREADY_JOINED';
    }

    let completed = false;
    try {
      for (const { channelId, afterSequence } of selections) {
        connection.channels.add(channelId);
        connection.cursors.set(channelId, afterSequence);
        connection.replaying.set(channelId, []);
      }
      await Promise.all(selections.map(({ room }) => rooms.join(room!, connection)));
      let remaining = config.MAX_BUFFERED_BYTES;
      const reserve = (bytes: number) => {
        if (bytes > remaining) return false;
        remaining -= bytes;
        return true;
      };
      const replays = await Promise.all(selections.map(({ channelId, afterSequence }) => replay(channelId, afterSequence, reserve)));
      for (const result of replays) if ('code' in result) return result.code;
      if (connection.socket.readyState !== WebSocket.OPEN) return 'CONNECTION_CLOSED';
      if (identity.expiresAt <= Date.now()) return 'AUTH_REQUIRED';

      for (let i = 0; i < selections.length; i++) {
        const { channelId } = selections[i]!;
        const result = replays[i]!;
        if ('messages' in result) {
          for (const item of result.messages) deliver(connection, channelId, { message: item }, JSON.stringify(item));
        }
        for (const event of connection.replaying.get(channelId) ?? []) {
          deliver(connection, channelId, event, JSON.stringify(event.message));
        }
        connection.replaying.delete(channelId);
      }
      completed = true;
    } finally {
      connection.replayBytes = 0;
      if (!completed) for (const channelId of requested) leave(connection, channelId);
    }
  }

  async function handle(connection: Connection, message: ClientMessage, authTimer: NodeJS.Timeout) {
    const { requestId } = message;
    const error = (code: string) => reply(connection, { type: 'ERROR', requestId, code });
    if (message.type === 'PING') return reply(connection, { type: 'PONG', requestId });
    if (message.type === 'AUTHENTICATE') {
      if (connection.identity) return error('ALREADY_AUTHENTICATED');
      const identity = await authenticate(message.token);
      if (!identity) return error('INVALID_TOKEN');
      if (connection.socket.readyState !== WebSocket.OPEN) return;
      clearTimeout(authTimer);
      connection.identity = identity;
      return reply(connection, { type: 'AUTHENTICATED', requestId, userId: identity.userId, username: identity.username });
    }
    const identity = connection.identity;
    if (!identity || identity.expiresAt <= Date.now()) return error('AUTH_REQUIRED');
    if (message.type === 'RESUME_SESSION') {
      const failure = await resume(connection, identity, message);
      return failure ? error(failure) : reply(connection, { type: 'SESSION_RESUMED', requestId });
    }

    const { channelId } = message;
    const room = rooms.get(channelId);
    if (!room) return error('UNKNOWN_CHANNEL');
    if (identity.channels !== '*' && !identity.channels.has(channelId)) return error('CHANNEL_FORBIDDEN');
    if (message.type === 'JOIN_CHANNEL') {
      if (!connection.channels.has(channelId)) {
        if (connection.channels.size >= config.MAX_CHANNELS_PER_CONNECTION) return error('CHANNEL_LIMIT');
        connection.channels.add(channelId);
        try {
          await rooms.join(room, connection);
        } catch (cause) {
          leave(connection, channelId);
          throw cause;
        }
      }
      if (rooms.get(channelId) !== room) return error('UNKNOWN_CHANNEL');
      return reply(connection, { type: 'CHANNEL_JOINED', requestId, channelId });
    }
    if (message.type === 'LEAVE_CHANNEL') {
      leave(connection, channelId);
      return reply(connection, { type: 'CHANNEL_LEFT', requestId, channelId });
    }
    if (!connection.channels.has(channelId)) return error('JOIN_REQUIRED');
    let userLimit = perUser.get(identity.userId);
    if (!userLimit) {
      if (perUser.size >= config.MAX_CONNECTIONS * 2) return error('RATE_LIMITED');
      userLimit = new TokenBucket(config.SEND_RATE, config.SEND_BURST);
      perUser.set(identity.userId, userLimit);
    }
    if (!takeFrom([connection.sends, userLimit, room.limit])) return error('RATE_LIMITED');
    counters.ingress++;
    const messageId = requestMessageId(identity.userId, channelId, requestId);
    const stage = await backend.submit({
      messageId, requestId, channelId, userId: identity.userId, username: identity.username,
      content: message.content, timestamp: Date.now(),
    });
    if (stage === 'persisted') counters.persisted++;
    reply(connection, { type: 'MESSAGE_ACK', requestId, messageId, stage });
  }

  function accept(socket: WebSocket, ip: string) {
    const connection: Connection = {
      socket, channels: new Set(), cursors: new Map(), replaying: new Map(), replayBytes: 0, alive: true,
      frames: new TokenBucket(40, 80),
      sends: new TokenBucket(config.SEND_RATE, config.SEND_BURST),
    };
    sockets.add(connection);
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    const authTimer = setTimeout(() => socket.terminate(), config.AUTH_TIMEOUT_MS);
    authTimer.unref();
    let pending = 0;
    let queue = Promise.resolve();

    socket.on('pong', () => { connection.alive = true; });
    socket.on('error', () => socket.terminate());
    socket.on('close', () => {
      clearTimeout(authTimer);
      sockets.delete(connection);
      const remaining = (perIp.get(ip) ?? 1) - 1;
      if (remaining) perIp.set(ip, remaining);
      else perIp.delete(ip);
      for (const channelId of connection.channels) leave(connection, channelId);
    });
    socket.on('message', (frame: RawData, binary: boolean) => {
      if (!takeFrom([connection.frames]) || pending >= 16) {
        socket.terminate();
        return;
      }
      const message = binary ? undefined : parseClientMessage(frame.toString());
      if (!message) {
        reply(connection, { type: 'ERROR', code: 'INVALID_FRAME' });
        return;
      }
      pending++;
      queue = queue.then(async () => {
        if (socket.readyState === WebSocket.OPEN) await handle(connection, message, authTimer);
      }).catch(() => {
        app.log.warn({ command: message.type }, 'Chat backend operation failed');
        reply(connection, { type: 'ERROR', requestId: message.requestId, code: 'BACKEND_UNAVAILABLE' });
      }).finally(() => { pending--; });
    });
  }

  app.server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/ws') return rejectUpgrade(socket, '404 Not Found');
    if (request.headers.origin !== undefined && !origins.has(request.headers.origin)) {
      return rejectUpgrade(socket, '403 Forbidden');
    }
    const forwarded = request.headers['x-real-ip'];
    const ip = config.TRUST_EDGE_PROXY && typeof forwarded === 'string' && isIP(forwarded)
      ? forwarded
      : request.socket.remoteAddress ?? 'unknown';
    if (!available() || sockets.size >= config.MAX_CONNECTIONS || (perIp.get(ip) ?? 0) >= config.MAX_CONNECTIONS_PER_IP) {
      return rejectUpgrade(socket, '503 Service Unavailable');
    }
    wss.handleUpgrade(request, socket, head, (ws) => accept(ws, ip));
  });

  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const connection of sockets) {
      if (!connection.alive || (connection.identity && connection.identity.expiresAt <= now)) {
        connection.socket.terminate();
      } else if (connection.socket.readyState === WebSocket.OPEN) {
        connection.alive = false;
        connection.socket.ping();
      }
    }
    const tick = performance.now();
    for (const [userId, bucket] of perUser) if (bucket.isFull(tick)) perUser.delete(userId);
  }, config.HEARTBEAT_MS);
  heartbeat.unref();

  app.get('/healthz', async () => ({ status: 'ok' }));
  app.get('/readyz', async (_request, response) =>
    available() ? { status: 'ready' } : response.code(503).send({ status: 'unavailable' }));
  app.get('/channels', async () => rooms.list());
  if (catalog) {
    if (config.CHANNEL_ADMIN_TOKEN) registerChannelAdmin(app, catalog, config.CHANNEL_ADMIN_TOKEN);
    app.addHook('onReady', async () => {
      await catalog.seed(config.CHANNEL_IDS);
      catalogueWatch = await followChannels(catalog, ({ id, policy }) => {
        if (policy) rooms.upsert(policy);
        else for (const viewer of rooms.remove(id)) {
          leave(viewer, id);
          reply(viewer, { type: 'ERROR', code: 'CHANNEL_REMOVED' });
        }
      });
      catalogReady = true;
      const stale = () => {
        if (closing) return;
        catalogReady = false;
        app.log.error('Channel catalog subscription ended');
        disconnectViewers();
      };
      void catalogueWatch.done.then(stale, stale);
    });
  }
  if (config.METRICS_ENABLED) {
    app.get('/metrics', async (_request, response) => {
      const cpu = process.cpuUsage();
      let buffered = 0;
      for (const connection of sockets) buffered += connection.socket.bufferedAmount;
      const metrics = {
        chat_websocket_connections: sockets.size,
        chat_websocket_buffered_bytes: buffered,
        chat_websocket_slow_disconnects_total: counters.slow,
        chat_gateway_ingress_total: counters.ingress,
        chat_gateway_persisted_total: counters.persisted,
        chat_gateway_deliveries_total: counters.deliveries,
        process_resident_memory_bytes: process.memoryUsage.rss(),
        process_cpu_seconds_total: (cpu.user + cpu.system) / 1_000_000,
        ...(latency.count ? { chat_gateway_delivery_p99_ms: latency.percentile(99) / 1_000_000 } : {}),
      };
      const body = Object.entries(metrics).map(([name, value]) =>
        '# TYPE ' + name + (name.endsWith('_total') ? ' counter' : ' gauge') + '\n' + name + ' ' + value,
      );
      let count = 0;
      const histogram = 'chat_gateway_delivery_delay_seconds';
      body.push('# TYPE ' + histogram + ' histogram');
      for (const [index, limit] of [...delayBuckets, '+Inf'].entries()) {
        count += delayCounts[index]!;
        body.push(histogram + '_bucket{le="' + limit + '"} ' + count);
      }
      body.push(histogram + '_count ' + count, histogram + '_sum ' + delaySum);
      return response.type('text/plain; version=0.0.4').send(body.join('\n') + '\n');
    });
  }
  function disconnectViewers() {
    for (const connection of sockets) connection.socket.terminate();
  }
  app.addHook('preClose', async () => {
    closing = true;
    catalogueWatch?.stop();
    clearInterval(heartbeat);
    disconnectViewers();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return { app, disconnectViewers };
}
