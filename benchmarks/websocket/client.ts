import { once } from 'node:events';
import { SignJWT } from 'jose';
import type { ClientMessage, ServerMessage } from '@live-chat/protocol';
import WebSocket from 'ws';
import type { ViewerCursor } from './tracker.ts';

type Pending = { expected: ServerMessage['type']; resolve(): void; reject(error: Error): void; timer: NodeJS.Timeout };
type Auth = { key: Uint8Array; issuer: string; audience: string };

export class Viewer implements ViewerCursor {
  readonly id: string;
  readonly channel: string;
  readonly url: string;
  cursor = 0;
  slot = -1;
  ready = false;
  private socket: WebSocket | undefined;
  private readonly pending = new Map<string, Pending>();
  private readonly auth: Auth;
  private readonly frame: (viewer: Viewer, frame: ServerMessage) => void;
  private readonly disconnected: (viewer: Viewer) => void;

  constructor(
    id: string, channel: string, url: string, auth: Auth,
    frame: (viewer: Viewer, frame: ServerMessage) => void, disconnected: (viewer: Viewer) => void,
  ) {
    this.id = id;
    this.channel = channel;
    this.url = url;
    this.auth = auth;
    this.frame = frame;
    this.disconnected = disconnected;
  }

  async connect(resume: boolean) {
    const token = await new SignJWT({ username: this.id, channels: [this.channel] })
      .setProtectedHeader({ alg: 'HS256' }).setSubject(this.id).setIssuer(this.auth.issuer)
      .setAudience(this.auth.audience).setExpirationTime('2h').sign(this.auth.key);
    const socket = new WebSocket(this.url, { maxPayload: 8192, handshakeTimeout: 8000, perMessageDeflate: false });
    this.socket = socket;
    this.ready = false;
    socket.on('error', () => {});
    socket.on('message', (input) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(input.toString()) as ServerMessage;
        if (!message || typeof message.type !== 'string') throw new Error('Invalid server frame');
      } catch {
        socket.terminate();
        return;
      }
      if ('requestId' in message && message.requestId !== undefined) {
        const pending = this.pending.get(message.requestId);
        if (pending && (message.type === 'ERROR' || message.type === pending.expected)) {
          this.pending.delete(message.requestId);
          clearTimeout(pending.timer);
          if (message.type === 'ERROR') pending.reject(new Error(message.code));
          else pending.resolve();
        }
      }
      this.frame(this, message);
    });
    socket.on('close', () => {
      if (this.socket !== socket) return;
      const wasReady = this.ready;
      this.ready = false;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Viewer closed before completing the request'));
      }
      this.pending.clear();
      if (wasReady) this.disconnected(this);
    });
    try {
      await once(socket, 'open', { signal: AbortSignal.timeout(8500) });
      await this.request({ type: 'AUTHENTICATE', requestId: 'auth', token }, 'AUTHENTICATED');
      if (resume) {
        await this.request({
          type: 'RESUME_SESSION', requestId: 'resume', channels: [{ channelId: this.channel, afterSequence: this.cursor }],
        }, 'SESSION_RESUMED');
      } else {
        await this.request({ type: 'JOIN_CHANNEL', requestId: 'join', channelId: this.channel }, 'CHANNEL_JOINED');
      }
      this.ready = true;
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  private request(message: ClientMessage, expected: ServerMessage['type']) {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.requestId);
        reject(new Error('Viewer request timed out: ' + message.type));
      }, 10000);
      this.pending.set(message.requestId, { expected, resolve, reject, timer });
      this.socket!.send(JSON.stringify(message));
    });
  }

  send(requestId: string, content: string) {
    if (!this.ready || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({ type: 'SEND_MESSAGE', requestId, channelId: this.channel, content }));
    return true;
  }

  close() { this.socket?.terminate(); }
}
