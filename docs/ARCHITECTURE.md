# Chat delivery architecture

```mermaid
flowchart LR
    Sender[Sending client] --> Gateway1[WebSocket gateway 1]
    Gateway1 --> Ingress[(JetStream ingress)]
    Ingress --> Worker[Partition worker]
    Control[Worker coordinator] --> Worker
    Worker --> Outcomes[(JetStream outcomes)]
    Outcomes --> Live[Core NATS room subjects]
    Live --> Gateway1
    Live --> Gateway2[WebSocket gateway 2]
    Gateway2 --> Viewer[Viewing client]
    Outcomes -->|Reconnect replay| Gateway2
```

Gateways authenticate WebSocket sessions, authorize channel access, validate commands, and enforce local token buckets. Each gateway subscribes to a room's live subject when its first viewer joins and unsubscribes when its last viewer leaves. Viewer counts reflect that gateway's local membership.

The gateway computes a stable logical partition from the channel ID and derives a message ID from the authenticated user, channel, and request ID. Reuse a send request ID only when retrying that same submission. A `persisted` ACK means the ingress stream accepted the publication. It can arrive before or after the moderation result.

Workers register a unique process token under their stable worker ID in replicated JetStream KV. They refresh the registration before its broker-managed expiration. The coordinator hashes the live worker IDs to assign each logical partition and publishes a versioned plan with compare-and-set. Each partition has one durable consumer with explicit acknowledgment and at most one outstanding ingress message.

For a live handoff, the old owner stops pulling, finishes its in-flight work, and releases its ownership record. The new owner compares the latest record before claiming the partition. An expired registration allows the desired owner to claim immediately. An ingress delivery left unacknowledged can wait up to 30 seconds for JetStream redelivery. Each claim appends a new record to the outcomes stream, and JetStream compares the latest ownership sequence as part of every outcome write. An old process cannot write new outcomes after its fence is replaced, even if it resumes from a pause.

Workers write an immutable accepted, flagged, or blocked outcome before acknowledging ingress. Invalid internal frames go to a bounded dead-letter stream containing the source sequence and a reason. Transient failures retry with exponential backoff. NATS deduplicates ingress publishes within a two-minute window. The outcome stream enforces one current record per message subject, so a retried ingress cannot publish a second outcome while the original is retained.

JetStream republishes committed outcomes through Core NATS. Each live frame carries the outcome stream sequence, which advances across all rooms. Clients receive accepted messages and sender-specific rejections. Rejection notifications go to live sessions. On reconnect, a gateway starts listening to live traffic, loads retained accepted messages after the client's cursor, then releases buffered live events in sequence. It rejects cursors older than the retention window and replays that exceed 256 outcomes per room, the configured time budget, or the connection's byte budget. A slow socket closes when its queued bytes cross the cap. A gateway broker disconnect closes its client sockets so clients can reconnect and replay.

| Subject | Purpose |
| --- | --- |
| `chat.ingress.<partition>` | Durable inbound chat |
| `chat.outcome.<channel>.<messageId>` | Durable moderation decisions and replay |
| `chat.live.<channel>.<messageId>` | Ephemeral live notification after outcome persistence |
| `chat.dead.<partition>` | Durable invalid-ingress metadata |
| `chat.owner.<partition>.<changeId>` | Durable partition ownership records used to fence writes |

All three data streams and both coordination buckets use three replicas by default across the four NATS brokers. Ingress retains unacknowledged records for up to 24 hours and stops accepting new data at its storage limit. Outcomes retain decisions for up to 48 hours and also reject new writes at capacity. Whole-stream retention limits and unavailable replication quorum bound recoverability. If the coordinator stops, existing owners can continue processing. New placement changes wait for a coordinator.
