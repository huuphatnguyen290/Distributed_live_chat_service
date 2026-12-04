import type { ChatMessage } from '@live-chat/protocol';

export type ReceiptState = 'sending' | 'persisted' | 'received' | 'rejected' | 'unconfirmed' | 'failed';
export type Receipt = {
  requestId: string;
  channelId: string;
  content: string;
  status: ReceiptState;
  messageId?: string;
  reason?: string;
};

export function appendMessage(messages: ChatMessage[], frame: ChatMessage) {
  if (messages.some(({ messageId }) => messageId === frame.messageId)) return messages;
  const tail = messages.at(-1);
  if (!tail || tail.sequence <= frame.sequence) return [...messages, frame].slice(-120);
  return [...messages, frame].sort((left, right) => left.sequence - right.sequence).slice(-120);
}

export function updateReceipt(receipts: Receipt[], requestId: string, update: Partial<Receipt>) {
  return receipts.map((receipt) => {
    if (receipt.requestId !== requestId) return receipt;
    return { ...receipt, ...update, status: receipt.status === 'rejected' ? 'rejected' : (update.status ?? receipt.status) };
  });
}
