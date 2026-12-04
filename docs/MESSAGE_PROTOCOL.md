# WebSocket protocol

Clients connect to `/ws` and exchange UTF-8 JSON text frames. Each command includes a client-generated `requestId` of up to 64 ASCII letters, numbers, underscores, or hyphens. Channel IDs use the same alphabet so they can be placed in broker subjects. Frames are limited to 8 KiB and chat content to 1 KiB of UTF-8.

| Client command | Additional fields | Response |
| --- | --- | --- |
| `AUTHENTICATE` | `token` | `AUTHENTICATED` |
| `JOIN_CHANNEL`, `LEAVE_CHANNEL` | `channelId` | `CHANNEL_JOINED`, `CHANNEL_LEFT` |
| `SEND_MESSAGE` | `channelId`, `content` | `MESSAGE_ACK` or `ERROR` |
| `RESUME_SESSION` | `channels` with `channelId` and `afterSequence` entries | Replayed `CHAT_MESSAGE` frames followed by `SESSION_RESUMED` |
| `PING` | | `PONG` |

`MESSAGE_ACK` at the `received` stage confirms an in-process submission. The `persisted` stage confirms durable ingress. Moderation can later return `MESSAGE_REJECTED` to the sender. Viewers receive `CHAT_MESSAGE` with the verified user ID, display name, stable message ID, content, timestamp, and replay cursor. Clients maintain a cursor per channel. Shared stream cursors can have gaps within a channel.
