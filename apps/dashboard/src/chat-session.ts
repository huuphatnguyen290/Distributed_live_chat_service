import type { ClientMessage, ServerMessage } from '@live-chat/protocol';

type Status = 'disconnected' | 'connecting' | 'reconnecting' | 'connecting-room' | 'connected';

type Hooks = {
  status(status: Status): void;
  frame(message: ServerMessage): void;
  notice(message: string): void;
};

const unavailableReplay = new Set(['REPLAY_UNAVAILABLE', 'REPLAY_LIMIT', 'REPLAY_GAP', 'INVALID_CURSOR']);
const explanations: Record<string, string> = {
  INVALID_TOKEN: 'The session token is invalid or has expired.',
  AUTH_REQUIRED: 'This session has expired. Connect with a fresh token.',
  UNKNOWN_CHANNEL: 'This channel is unavailable.',
  CHANNEL_FORBIDDEN: 'This token does not grant access to the selected channel.',
  CHANNEL_REMOVED: 'The current channel was removed. Select another channel to continue.',
  RATE_LIMITED: 'The message rate limit was reached. Wait briefly and try again.',
  BACKEND_UNAVAILABLE: 'The gateway could not reach the chat backend.',
};

export function requestId() {
  return crypto.getRandomValues(new Uint32Array(3)).join('-');
}

export function explain(code: string) { return explanations[code] ?? code.replaceAll('_', ' ').toLowerCase(); }

export class ChatSession {
  private socket: WebSocket | undefined;
  private room = '';
  private subscription: { room: string; request: string; resume: boolean } | undefined;
  private authRequest: string | undefined;
  private authenticated = false;
  private ready = false;
  private stopped = false;
  private attempts = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly token: string;
  private readonly hooks: Hooks;
  private readonly cursor = new Map<string, number>();

  constructor(token: string, room: string, hooks: Hooks) {
    this.token = token;
    this.room = room;
    this.hooks = hooks;
    this.open();
  }

  select(room: string) {
    if (this.room === room) return;
    this.room = room;
    const previous = this.subscription?.room;
    if (previous) this.send({ type: 'LEAVE_CHANNEL', requestId: requestId(), channelId: previous });
    this.subscription = undefined;
    if (this.authenticated) this.join();
  }

  message(content: string, request: string) {
    return this.ready && this.send({ type: 'SEND_MESSAGE', requestId: request, channelId: this.room, content });
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.socket?.close();
  }

  private send(frame: ClientMessage) {
    if (this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  private join(replay = true) {
    if (!this.room) return;
    const after = this.cursor.get(this.room);
    const request = requestId();
    const resume = replay && after !== undefined;
    this.ready = false;
    this.subscription = { room: this.room, request, resume };
    this.hooks.status('connecting-room');
    if (resume) {
      this.send({ type: 'RESUME_SESSION', requestId: request, channels: [{ channelId: this.room, afterSequence: after }] });
    } else {
      this.send({ type: 'JOIN_CHANNEL', requestId: request, channelId: this.room });
    }
  }

  private receive(message: ServerMessage) {
    if (message.type === 'AUTHENTICATED') {
      this.authenticated = true;
      this.attempts = 0;
      this.join();
    } else if (message.type === 'CHAT_MESSAGE') {
      const cursor = this.cursor.get(message.channelId) ?? 0;
      this.cursor.delete(message.channelId);
      this.cursor.set(message.channelId, Math.max(cursor, message.sequence));
      if (this.cursor.size > 32) this.cursor.delete(this.cursor.keys().next().value!);
    } else if ((message.type === 'CHANNEL_JOINED' || message.type === 'SESSION_RESUMED') && message.requestId === this.subscription?.request) {
      this.ready = true;
      if (!this.cursor.has(this.room)) this.cursor.set(this.room, 0);
      this.hooks.status('connected');
      if (message.type === 'SESSION_RESUMED') this.hooks.notice('Reconnected to the room. Available messages were replayed.');
    } else if (message.type === 'ERROR') {
      if (message.code === 'CHANNEL_REMOVED') {
        this.ready = false;
        this.subscription = undefined;
        this.hooks.notice(explain(message.code));
        this.hooks.status('connecting-room');
      } else if (message.requestId === this.authRequest) {
        this.hooks.notice(explain(message.code));
        this.hooks.status('disconnected');
        this.stop();
      } else if (message.requestId === this.subscription?.request) {
        if (this.subscription?.resume && unavailableReplay.has(message.code)) {
          if (message.code === 'INVALID_CURSOR') this.cursor.delete(this.room);
          this.hooks.notice('Missed messages could not be replayed. Rejoining for live messages.');
          this.join(false);
        } else {
          this.hooks.notice(explain(message.code));
          this.hooks.status('connecting-room');
        }
      } else if (message.code === 'AUTH_REQUIRED') {
        this.hooks.notice(explain(message.code));
        this.hooks.status('disconnected');
        this.stop();
      }
    }
    this.hooks.frame(message);
  }

  private open() {
    if (this.stopped) return;
    this.hooks.status(this.attempts ? 'reconnecting' : 'connecting');
    this.authenticated = false;
    this.ready = false;
    this.subscription = undefined;
    const target = new URL('/ws', window.location.href);
    target.protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(target);
    this.socket = socket;
    socket.onopen = () => {
      this.authRequest = requestId();
      this.send({ type: 'AUTHENTICATE', requestId: this.authRequest, token: this.token });
    };
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string' || socket !== this.socket || this.stopped) return;
      let message: ServerMessage;
      try { message = JSON.parse(data) as ServerMessage; } catch { return; }
      if (message && typeof message.type === 'string') this.receive(message);
    };
    socket.onclose = () => {
      if (socket !== this.socket || this.stopped) return;
      this.authenticated = false;
      this.ready = false;
      this.hooks.status('reconnecting');
      this.hooks.notice('Connection interrupted. Attempting to reconnect.');
      const wait = Math.min(500 * 2 ** this.attempts++, 8000);
      this.timer = setTimeout(() => this.open(), wait + Math.random() * 200);
    };
  }
}
