# Final project report

Distributed Live Chat accepts authenticated WebSocket messages, durably processes them through JetStream, and fans accepted chat out to viewers across gateways. The local stack runs three gateways behind NGINX, four NATS servers, four workers, a placement coordinator, Prometheus, Grafana, and the React dashboard.

## Delivery and operations

- The gateway validates JWT claims, message sizes, origins, and channel membership. Token buckets govern local connection, user, and channel rates. Slow sockets are disconnected and can reconnect with replay cursors.
- JetStream stores ingress, moderation outcomes, and dead-letter metadata with three replicas in the four-broker deployment. The worker persists the outcome before acknowledging ingress.
- The coordinator places 64 logical partitions on a consistent hash ring. Workers renew broker-managed registrations, drain on graceful handoff, and use stream-sequence fences to prevent stale owners from publishing new outcomes.
- The channel catalog supports authenticated creation, revision-checked updates, room-specific moderation and rate policies, and durable tombstones on deletion. The dashboard reads real topology, gateway metrics, partition ownership, and per-room moderation totals.

[Architecture and message lifecycle](ARCHITECTURE.md) · [Wire protocol](MESSAGE_PROTOCOL.md) · [Channel administration](CHANNELS.md)

## Performance acceptance

| Target | Observed result |
| --- | --- |
| 10,000 concurrent viewers | 10,000 of 10,000 joined and stayed connected through a 20-second measurement |
| p99 below 150 ms | **12.15 ms** at 100 published messages/s on the finished code. p50 was 3.38 ms and p95 was 4.12 ms |
| Zero missing expected deliveries on scale-out | **24,000 of 24,000** arrived with zero duplicates while adding a fifth worker and broker |
| At least 50,000 isolated moderation checks per second | **846,684 messages/s** median at 50,000 phrases and 128 UTF-16 code units |

The 10,000-viewer run produced approximately 10,000 unique deliveries/s across the gateways. The three gateway processes used 384.3 MiB peak aggregate RSS. The initial sweep measured 15.65 ms p99 and is kept alongside the final run. The isolated moderation benchmark verified matching results across all three implementations.

In a separate 500-viewer throughput sweep, the cluster persisted 500 messages/s with 33.49 ms p99. At 2,000 offered sends/s it persisted about 1,225 messages/s, with 6,198 unconfirmed sends and 1,548.75 ms p99. Every expected delivery from acknowledged sends arrived.

Graceful scale-out moved 11 of 64 partitions in 4.33 seconds. In a worker-kill run with a five-second acknowledgment wait, ownership recovered in 6.22 seconds and all 24,000 expected deliveries arrived. When the outcome leader was killed, a new leader was observed after 7.09 seconds and all 166 disconnected viewers resumed. The broker failure run recorded one unconfirmed send and 174 publisher slots during client unavailability.

In the gateway restart experiment, one process was offline for two seconds before being restarted. All 167 disconnected viewers resumed, and all 22,780 expected deliveries arrived with zero duplicates. The fault caused 61 publisher slots to be skipped. A separate Node.js profile at 500 sends/s identified socket writes as the largest active gateway frame.

[Reproduction commands and complete measurements](BENCHMARKS.md) · [Final WebSocket data](../benchmarks/results/final-websocket.json) · [Failure data](../benchmarks/results/live-chat.json) · [Moderation data](../benchmarks/results/moderation.json)

## Repository structure and verification

| Path | Purpose |
| --- | --- |
| `apps/gateway` | Fastify, WebSocket sessions, room fan-out, channel administration |
| `apps/chat-worker` | Partition consumers, moderation and fenced outcome writes |
| `apps/coordinator` | Worker placement, operational snapshots, and durable channel counts |
| `apps/dashboard` | React chat and operations views |
| `packages` | Protocol schemas, algorithms, rate limiting, and JetStream integration |
| `benchmarks` | Load drivers, recovery experiments, and measured data |
| `infrastructure` | Broker, NGINX, Prometheus, and Grafana configuration |

Run `pnpm stack:up` and `pnpm stack:smoke` to exercise the packaged deployment. The full suite has 51 automated tests covering algorithms, WebSockets, the outbound byte limit, JetStream, partition handoff, interrupted ingress, channel catalog, and dashboard data. [Launch and scaling guide](DEPLOYMENT.md)

## Delivery limits

Delivery is at least once within retention and quorum limits. Gateways suppress live duplicates by cursor, and replay can recover retained accepted messages. The live path can pause during elections or worker lease expiration. A publish without a confirmed acknowledgment has unknown status until verified or retried with the same request ID.

The load results apply to the reported workload on a single host. A longer run, multi-host broker network partition testing, and production TLS and identity integration would extend the evidence. The configurable rate buckets enforce limits in each gateway process.

## Evidence-backed résumé bullets

- Recorded 200,000 WebSocket deliveries across 10,000 concurrent viewers with 12.15 ms p99 latency in a measured local three-gateway workload.
- Added a fifth NATS broker and worker during live traffic, moved 11 of 64 partitions with fenced ownership, and verified all 24,000 expected deliveries arrived.
- Built a TypeScript Aho–Corasick matcher that processed a median 846,684 messages per second against 50,000 phrases in an isolated benchmark.

[Learning guide](LEARNING_GUIDE.md) · [25 technical interview questions and answers](INTERVIEW.md)
