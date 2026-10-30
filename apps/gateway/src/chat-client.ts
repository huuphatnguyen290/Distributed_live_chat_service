import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { channelIdSchema } from '@live-chat/protocol';
import type { ClientMessage, ServerMessage } from '@live-chat/protocol';
import WebSocket from 'ws';

const [channelId = 'general', url = 'ws://127.0.0.1:8080/ws'] = process.argv.slice(2);
const configuredToken = process.env.CHAT_TOKEN;
if (!configuredToken || !channelIdSchema.safeParse(channelId).success) {
  throw new Error('Set CHAT_TOKEN and run pnpm chat [channel-id] [websocket-url]');
}
const token: string = configuredToken;

const input = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
let socket: WebSocket;
let retry: NodeJS.Timeout | undefined;
let attempts = 0;
let stopped = false;
let joined = false;
let joinedBefore = false;
let cursor = 0;
let resumeRequest: string | undefined;

function send(message: ClientMessage) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function join() {
  send({ type: 'JOIN_CHANNEL', requestId: randomUUID(), channelId });
}

function display(text: string) {
  // Render terminal control characters as printable escapes.
  return JSON.stringify(text).slice(1, -1).replace(/[\u007f-\u009f]/g, (character) =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

function connect() {
  socket = new WebSocket(url, { handshakeTimeout: 5000, maxPayload: 8192 });
  socket.on('open', () => send({ type: 'AUTHENTICATE', requestId: randomUUID(), token }));
  socket.on('message', (data) => {
    let frame: ServerMessage;
    try {
      frame = JSON.parse(data.toString()) as ServerMessage;
    } catch {
      return;
    }
    switch (frame.type) {
      case 'AUTHENTICATED':
        if (!joinedBefore) join();
        else {
          resumeRequest = randomUUID();
          send({ type: 'RESUME_SESSION', requestId: resumeRequest, channels: [{ channelId, afterSequence: cursor }] });
        }
        break;
      case 'CHANNEL_JOINED':
      case 'SESSION_RESUMED':
        attempts = 0;
        joined = true;
        joinedBefore = true;
        console.error('Joined ' + channelId);
        break;
      case 'CHAT_MESSAGE':
        if (frame.channelId === channelId && frame.sequence > cursor) {
          cursor = frame.sequence;
          console.log(display(frame.username) + ': ' + display(frame.content));
        }
        break;
      case 'MESSAGE_REJECTED':
        console.error(frame.code);
        break;
      case 'ERROR':
        if (frame.code === 'REPLAY_UNAVAILABLE' && frame.requestId === resumeRequest) {
          cursor = 0;
          join();
        } else {
          console.error(frame.code);
          if (!joined) {
            process.exitCode = 1;
            input.close();
          }
        }
        break;
    }
  });
  socket.on('error', () => console.error('WebSocket connection failed'));
  socket.on('close', () => {
    joined = false;
    if (!stopped) {
      const delay = Math.min(5000, 250 * 2 ** attempts++);
      retry = setTimeout(connect, delay + Math.random() * 150);
    }
  });
}

input.on('line', (content) => {
  if (!joined) {
    console.error('Waiting for a room connection');
    return;
  }
  send({ type: 'SEND_MESSAGE', requestId: randomUUID(), channelId, content });
});
input.on('close', () => {
  stopped = true;
  clearTimeout(retry);
  socket?.terminate();
});
process.on('SIGINT', () => input.close());
connect();
