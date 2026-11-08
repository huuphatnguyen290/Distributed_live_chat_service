# Delivery, ownership, and recovery

This service separates socket handling, message processing, and placement. Gateways keep connection state. Workers moderate durable ingress. The coordinator translates current worker registrations into desired partition assignments. Each partition’s ownership record determines which worker can write a new outcome. [Service topology](ARCHITECTURE.md)

## Delivery contract

| Boundary | What completion means |
| --- | --- |
| Client → gateway | The gateway validates the frame, checks the authenticated identity’s room scope and membership, and applies rate limits before publishing. |
| Gateway → JetStream | `MESSAGE_ACK` with stage `persisted` means JetStream acknowledged ingress. The standalone gateway uses stage `received` for local processing. |
| Worker → outcomes | The worker persists an accepted, flagged, or blocked outcome. The partition ownership fence applies to new writes. The worker acknowledges ingress after the outcome exists. |
| JetStream → live gateway | The outcomes stream republishes the committed result to Core NATS. Each subscribed gateway forwards it to relevant local sockets. |
| Gateway → viewer | A chat frame carries a stable ID and stream sequence. The client can use the sequence for room-specific replay. Confirming that a person read the message would require a separate client event. |

A sender can receive the publish acknowledgment before or after a live result. A connection lost before the client sees its acknowledgment leaves an unknown outcome. Retry that submission with the same request ID. The same authenticated user and channel then produce the same message ID. JetStream deduplicates ingress for two minutes and enforces one retained outcome per message subject. Reusing an old request ID for different content conflicts with that identity contract. [Protocol](MESSAGE_PROTOCOL.md), [gateway ID derivation](../apps/gateway/src/server.ts), [broker settings](../packages/nats-client/src/index.ts)

```mermaid
sequenceDiagram
    participant S as Sender
    participant G as Gateway
    participant J as JetStream
    participant W as Partition worker
    participant V as Viewer
    S->>G: SEND_MESSAGE with request ID
    G->>J: Publish to ingress partition
    J-->>G: Publish acknowledgment
    G-->>S: MESSAGE_ACK persisted
    W->>J: Pull durable ingress
    J-->>W: Message
    W->>J: Write outcome with ownership fence
    J-->>W: Outcome acknowledgment
    par Live notification
        J-->>G: Republish committed outcome
        G-->>V: CHAT_MESSAGE with stream sequence
    and Consumer progress
        W->>J: Acknowledge ingress
    end
```

## Ordering and reconnect

Messages for the same channel use the same logical partition. Its durable consumer allows one outstanding ingress acknowledgment at a time. The outcomes stream assigns global sequence numbers across rooms and ownership records. A viewer keeps a high-water mark per room and can legitimately see gaps in its sequence numbers. Those numbers describe the order in which outcomes and ownership records reach the stream. [Stream setup](../packages/nats-client/src/index.ts), [ownership subjects](../packages/nats-client/src/ownership.ts)

During resume, the gateway validates room scope, registers live interest, and temporarily buffers live events for the reconnecting socket. It reads retained accepted messages after the requested cursor through the observed stream high-water mark, then drains the live buffer and suppresses sequences it already delivered. It reports an error for an invalid or expired cursor or if replay exceeds the count, time, or byte budget. Rejection notifications target live sender sessions. The current history exchange returns accepted chat messages. [Replay implementation](../apps/gateway/src/nats-backend.ts), [gateway resume handling](../apps/gateway/src/server.ts)

## How a partition moves

1. A worker registers its stable worker ID and a fresh process token in replicated JetStream KV. It renews the entry before the broker-managed lease expires.
2. The coordinator computes desired placement from live registrations. It publishes a new version with compare-and-set, and the fixed logical partition subjects stay in place.
3. The old live owner stops pulling, waits for its in-flight processor, and releases its ownership record. The desired owner then claims the latest available ownership sequence.
4. If the old registration expires, the desired owner can claim the partition without waiting for a graceful release. A newer ownership sequence fences future writes from the old owner.
5. The new owner attaches to the same durable consumer. A previously delivered ingress may still wait for acknowledgment expiry, so ownership recovery can precede redelivery.

A worker may pause after seeing its old ownership record and resume after another worker claims the partition. Checking the fence in the same JetStream publish as the outcome prevents the paused worker from committing a stale write. A retry that discovers an already retained outcome can acknowledge ingress without creating another outcome. [Coordinator and lease code](../packages/nats-client/src/control.ts), [compare-and-set ownership](../packages/nats-client/src/ownership.ts), [handoff loop](../apps/chat-worker/src/managed.ts)

## Failure behavior

| Failure | Recovery behavior and boundary |
| --- | --- |
| Worker crashes before outcome persistence | The durable consumer redelivers the unacknowledged ingress after its acknowledgment wait. Desired placement can change when the old worker’s registration expires. |
| Worker crashes after outcome persistence | The next attempt finds the retained outcome or is deduplicated by JetStream. It can finish the ingress acknowledgment with the outcome already committed. |
| Worker resumes after losing ownership | JetStream compares the latest ownership sequence while publishing the outcome and rejects a stale fence. |
| Gateway disconnects from NATS | The gateway closes viewer sockets so clients can reconnect and request retained chat. An in-flight submit without a client-visible acknowledgment has unknown status. |
| Coordinator stops | Existing owners can keep processing with their current fences. A restart or another coordinator is needed to publish fresh desired placement. |
| Stream leader fails with quorum intact | JetStream can elect a new leader. Publish, pull, or replay operations may time out during the transition. |
| A stream loses quorum | Durable operations can become unavailable. An unconfirmed send remains unknown until the client retries or checks durable state after recovery. |

The default ingress retains unacknowledged records for up to 24 hours. Outcomes retain records for up to 48 hours, and replay is independently bounded per room and socket. New durable writes can be refused at storage limits. These settings bound recoverability and the scope of deduplication. Operators should monitor lag and remaining capacity before retention expiry or storage pressure makes recovery incomplete. [Stream and consumer limits](../packages/nats-client/src/index.ts), [JetStream clustering](https://docs.nats.io/learn/topologies/jetstream-in-a-cluster)

## What the lab verified

- Adding a fifth broker and worker moved 11 of 64 partitions in 4.33 seconds. All 24,000 expected viewer deliveries arrived with zero observed duplicates.
- Killing a worker with the five-second acknowledgment setting moved 24 partitions in 6.22 seconds and delivered all 24,000 expected viewer copies. The default 30-second acknowledgment run showed a longer latency tail while waiting for redelivery.
- Killing the outcome stream leader produced a new leader in 7.09 seconds. All 166 disconnected viewers resumed, and all 20,500 expected deliveries for acknowledged sends arrived. The run also recorded one unconfirmed send and 174 skipped publisher slots while clients were unavailable.

These are observations for the measured local workload. Start with the captured counts and timing when comparing another deployment. The benchmarks and integration tests exercise different failure points, and the results provide evidence within the tested recovery windows. [Reproduction and environment](BENCHMARKS.md), [machine-readable results](../benchmarks/results/live-chat.json), [unacknowledged-ingress recovery test](../apps/chat-worker/src/abrupt-recovery.test.ts)
