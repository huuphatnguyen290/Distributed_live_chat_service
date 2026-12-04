import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { compileModeration } from '@live-chat/aho-corasick';
import { MAX_FRAME_BYTES, parseClientMessage } from '@live-chat/protocol';
import type { ClientMessage, ServerMessage } from '@live-chat/protocol';
import { TokenBucket, takeFrom } from '@live-chat/rate-limiter';
import Fastify from 'fastify';
import WebSocket, { WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { createAuthenticator } from './auth.ts';
import type { Identity } from './auth.ts';
import { localBackend } from './backend.ts';
import type { ChatBackend } from './backend.ts';
import type { GatewayConfig } from './config.ts';
import { createRooms } from './rooms.ts';

type Connection = {
  socket: WebSocket;
  identity?: Identity;
  channels: Set<string>;
  frames: TokenBucket;
  sends: TokenBucket;
  alive: boolean;
};

function rejectUpgrade(socket: Duplex, status: string) {
  socket.on('error', () => socket.destroy());
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

export function createGateway(
  config: GatewayConfig,
  { logger = true, backend = localBackend(compileModeration(config.MODERATION_PHRASES, config.MODERATION_ACTION)) }:
    { logger?: boolean; backend?: ChatBackend } = {},
) {
  const app = Fastify({ logger });
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false });
  const sockets = new Set<Connection>();
  const perIp = new Map<string, number>();
  const perUser = new Map<string, TokenBucket>();
  const origins = new Set(config.WS_ORIGINS);
  const authenticate = createAuthenticator(config);
  let closing = false;

  function send(connection: Connection, frame: string) {
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    if (connection.socket.bufferedAmount + Buffer.byteLength(frame) > config.MAX_BUFFERED_BYTES) {
      connection.socket.terminate();
      return;
    }
    connection.socket.send(frame);
  }

  const rooms = createRooms<Connection>(config, backend, (viewers, event) => {
    const frame = JSON.stringify(event.message);
    const now = Date.now();
    for (const viewer of viewers) {
      if (viewer.identity && viewer.identity.expiresAt > now &&
        (!('userId' in event) || event.userId === viewer.identity.userId)) send(viewer, frame);
    }
  });

  function reply(connection: Connection, message: ServerMessage) {
    send(connection, JSON.stringify(message));
  }

  function leave(connection: Connection, channelId: string) {
    connection.channels.delete(channelId);
    const room = rooms.get(channelId);
    if (room) rooms.leave(room, connection);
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
    if (message.type === 'RESUME_SESSION') return error('REPLAY_UNAVAILABLE');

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
    const messageId = randomUUID();
    const stage = await backend.submit({
      messageId, requestId, channelId, userId: identity.userId, username: identity.username,
      content: message.content, timestamp: Date.now(),
    });
    reply(connection, { type: 'MESSAGE_ACK', requestId, messageId, stage });
  }

  function accept(socket: WebSocket, ip: string) {
    const connection: Connection = {
      socket, channels: new Set(), alive: true,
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
    const ip = request.socket.remoteAddress ?? 'unknown';
    if (closing || sockets.size >= config.MAX_CONNECTIONS || (perIp.get(ip) ?? 0) >= config.MAX_CONNECTIONS_PER_IP) {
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
  app.get('/channels', async () => rooms.list());
  app.addHook('preClose', async () => {
    closing = true;
    clearInterval(heartbeat);
    for (const connection of sockets) connection.socket.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  });
  return { app };
}
