import { Hash, LogIn, Radio, Send, Users } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ChatMessage } from '@live-chat/protocol';
import { MAX_CONTENT_BYTES } from '@live-chat/protocol';
import { appendMessage, updateReceipt } from './chat-feed.ts';
import type { Receipt } from './chat-feed.ts';
import { ChatSession, explain, requestId } from './chat-session.ts';
import type { Channel } from './telemetry.ts';
import { clock, Empty, number, PageHeader, Panel } from './ui.tsx';

const statusText = {
  disconnected: 'Disconnected', connecting: 'Connecting…', reconnecting: 'Reconnecting…',
  'connecting-room': 'Joining room', connected: 'Connected',
} as const;

const receiptText = {
  sending: 'Sending…', persisted: 'Persisted · waiting for delivery',
  received: 'Accepted by the gateway', rejected: 'Blocked by moderation',
  unconfirmed: 'Acknowledgment unconfirmed', failed: 'Message not sent',
};

export default function Chat({ channels }: { channels: Channel[] | undefined }) {
  const [fallback, setFallback] = useState<Channel[]>([]);
  const [roomChoice, select] = useState('');
  const [token, setToken] = useState('');
  const [draft, setDraft] = useState('');
  const [status, setStatus] = useState<keyof typeof statusText>('disconnected');
  const [notice, showNotice] = useState('');
  const [receipts, updateReceipts] = useState<Receipt[]>([]);
  const [messages, setMessages] = useState<Map<string, ChatMessage[]>>(new Map());
  const session = useRef<ChatSession>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const available = channels?.length ? channels : fallback;
  const room = available.find(({ id }) => id === roomChoice) ??
    available.find(({ id }) => id === 'general') ?? available[0];
  const chat = room ? messages.get(room.id) ?? [] : [];
  const latest = receipts.findLast((receipt) => receipt.channelId === room?.id);

  useEffect(() => {
    if (channels?.length) return;
    const cancel = new AbortController();
    const poll = async () => {
      try {
        const answer = await fetch('/channels', { signal: cancel.signal, cache: 'no-store' });
        const data: unknown = answer.ok ? await answer.json() : null;
        if (Array.isArray(data) && !cancel.signal.aborted) setFallback(data as Channel[]);
      } catch { /* Gateway can be starting. */ }
    };
    void poll();
    const timer = setInterval(() => void poll(), 4500);
    return () => { cancel.abort(); clearInterval(timer); };
  }, [channels?.length]);

  useEffect(() => {
    if (room?.id) session.current?.select(room.id);
    stickToBottom.current = true;
  }, [room?.id]);

  useEffect(() => () => session.current?.stop(), []);

  useEffect(() => {
    if (scroll.current && stickToBottom.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [messages, room?.id]);

  function connect() {
    if (!room || !token.trim()) return;
    session.current?.stop();
    setMessages(new Map());
    updateReceipts([]);
    showNotice('');
    session.current = new ChatSession(token.trim(), room.id, {
      status(value) {
        setStatus(value);
        if (value === 'reconnecting') {
          updateReceipts((previous) => previous.map((receipt) =>
            receipt.status === 'sending' ? { ...receipt, status: 'unconfirmed' } : receipt));
        }
      },
      notice: showNotice,
      frame(frame) {
        if (frame.type === 'CHAT_MESSAGE') {
          setMessages((previous) => {
            const current = previous.get(frame.channelId) ?? [];
            const next = appendMessage(current, frame);
            if (next === current) return previous;
            const rooms = new Map(previous);
            rooms.delete(frame.channelId);
            rooms.set(frame.channelId, next);
            if (rooms.size > 16) rooms.delete(rooms.keys().next().value!);
            return rooms;
          });
        } else if (frame.type === 'MESSAGE_ACK') {
          updateReceipts((previous) => updateReceipt(previous, frame.requestId, { status: frame.stage, messageId: frame.messageId }));
        } else if (frame.type === 'MESSAGE_REJECTED') {
          updateReceipts((previous) => updateReceipt(previous, frame.requestId, { status: 'rejected', reason: 'Blocked by the configured phrase policy.', messageId: frame.messageId }));
        } else if (frame.type === 'ERROR' && frame.requestId) {
          updateReceipts((previous) => updateReceipt(previous, frame.requestId!, { status: 'failed', reason: explain(frame.code) }));
        }
      },
    });
    setToken('');
  }

  function send(content: string, retry?: Receipt) {
    if (!room || !content.trim() || new TextEncoder().encode(content).length > MAX_CONTENT_BYTES) return;
    const id = retry?.requestId ?? requestId();
    if (!session.current?.message(content, id)) return;
    updateReceipts((previous) => retry ? updateReceipt(previous, id, { status: 'sending' }) :
      [...previous, { requestId: id, channelId: room.id, content, status: 'sending' as const }].slice(-30));
    setDraft('');
    showNotice('');
  }

  const delivered = latest?.messageId && chat.some(({ messageId }) => messageId === latest.messageId);
  const draftBytes = new TextEncoder().encode(draft).length;
  return <>
    <PageHeader title="Live Chat" description="Join a room to send, receive, and replay chat messages over WebSockets." />
    {status === 'disconnected' && <div className="panel chat-login">
      <form className="form-row" onSubmit={(event) => { event.preventDefault(); connect(); }}>
        <label><span className="field-label">Session token</span>
          <input className="control" type="password" value={token} onChange={(event) => setToken(event.target.value)} placeholder="Paste a signed JWT" autoComplete="off" required />
        </label>
        <button className="action primary" type="submit" disabled={!room || !token.trim()}><LogIn size={15} />Connect</button>
      </form>
      <p>Generate a local token with <code className="mono">pnpm --silent token alice Alice general</code>.</p>
    </div>}
    {notice && <p className={'notice ' + (status === 'disconnected' ? 'error' : '')} role="status">{notice}</p>}
    <div className="chat-grid">
      <Panel title="Channels" detail="Available rooms" actions={<Hash size={16} className="text-subtle" />}>
        {available.length ? <div className="room-list">{available.map(({ id, name, viewers }) => <button key={id} type="button"
          className="room" aria-pressed={room?.id === id} onClick={() => { select(id); showNotice(''); }}>
          <Hash size={14} aria-hidden="true" /><span>{name}</span><span className="room-count" aria-label={`${viewers} viewers`}>{number(viewers)}</span>
        </button>)}</div> : <Empty>Waiting for available channels.</Empty>}
      </Panel>
      <section className="panel chat-panel" aria-label={room ? room.name + ' messages' : 'Chat messages'}>
        <div className="chat-head">
          <div><h2><Hash size={18} className="text-muted" />{room?.name ?? 'Chat'}</h2>
            <p><Users size={13} className="mr-1 inline" />{room ? number(room.viewers) + ' viewers' : 'No channel selected'}</p>
          </div>
          <div className="flex items-center gap-2">
            <span className={'badge ' + (status === 'connected' ? 'positive' : 'warning')}><Radio size={13} />{statusText[status]}</span>
            {status !== 'disconnected' && <button className="action ghost" type="button" onClick={() => {
              session.current?.stop(); session.current = undefined; setStatus('disconnected'); showNotice('');
            }}>Disconnect</button>}
          </div>
        </div>
        <div className="chat-list" ref={scroll} role="log" aria-label="Chat messages" aria-live="polite" onScroll={(event) => {
          const area = event.currentTarget;
          stickToBottom.current = area.scrollHeight - area.scrollTop - area.clientHeight < 45;
        }}>
          {chat.length ? chat.map((message) => <article className="chat-line" key={message.messageId}>
            <span className="chat-avatar" aria-hidden="true">{message.username.slice(0, 2).toUpperCase()}</span>
            <div><div className="chat-by"><strong>{message.username}</strong><time dateTime={new Date(message.timestamp).toISOString()}>{clock(message.timestamp)}</time></div>
              <p className="chat-text">{message.content}</p></div>
          </article>) : <Empty>{status === 'connected' ? 'No messages yet. Start the conversation.' : 'Connect with a token to enter the room.'}</Empty>}
        </div>
        <form className="chat-send" onSubmit={(event) => { event.preventDefault(); send(draft); }}>
          <label><span className="field-label">Message</span>
            <input className="control" value={draft} onChange={(event) => setDraft(event.target.value)}
              placeholder={room ? `Message #${room.id}` : 'Select a channel'} maxLength={MAX_CONTENT_BYTES} disabled={status !== 'connected'} />
          </label>
          <button className="action primary" type="submit" disabled={status !== 'connected' || !draft.trim() || draftBytes > MAX_CONTENT_BYTES}><Send size={15} />Send</button>
        </form>
        {draftBytes > MAX_CONTENT_BYTES && <p className="chat-receipt text-amber-300">Message exceeds the 1,024-byte limit.</p>}
        {latest && <div className="chat-receipt" role="status">
          {delivered ? 'Delivered to this client' : receiptText[latest.status]}{latest.reason ? ' · ' + latest.reason : ''}
          {latest.status === 'unconfirmed' && status === 'connected' && <button type="button" className="btn-link ml-2" onClick={() => send(latest.content, latest)}>Retry message</button>}
        </div>}
      </section>
    </div>
  </>;
}
