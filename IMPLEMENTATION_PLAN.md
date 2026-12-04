# Distributed Live Chat Service Implementation Plan

## Day 1

- [x] Initialize the pnpm workspace, strict TypeScript checks, lint, and GitHub Actions.
- [x] Define and test the WebSocket protocol.
- [x] Build authenticated single-gateway chat with validated environment settings, bounded fan-out, channel membership, rate limits, and heartbeat.
- [x] Add a terminal chat client and a local token command.
- [x] Implement Aho–Corasick moderation and wire it into local chat.
- [x] Record an isolated moderation benchmark against includes and regex baselines.
- [x] Start the four-broker JetStream cluster and verify its routes and elected leader.
- [x] Add durable ingress and outcomes, and verify cross-gateway fan-out and replay.
- [x] Implement consistent hashing and measure channel movement against modulo assignment.

## Day 2

- [x] Verify broker-side fencing and concurrent ownership changes on JetStream.
- [x] Add worker registration, a versioned assignment plan, and live handoff.
- [ ] Exercise graceful scaling, abrupt worker failure, broker failure, replay, and duplicate suppression.
- [ ] Run the load-generator workload at increasing client counts and record connection, latency, throughput, memory, and delivery measurements.
- [ ] Connect the React dashboard, Prometheus, and Grafana to real system data.
- [ ] Finish deployment verification, architecture and learning guides, screenshots, and the final evidence-backed report.

## Delivery design

The first working path uses a local message backend and in-memory membership. The durable path retains ingress and outcomes separately. A gateway acknowledges ingress after JetStream stores it. A worker acknowledges consumption after writing the moderation decision. Gateways fan out only to their local room members. Clients resume from their last delivered sequence, which is scoped to the delivery stream.

Logical partition subjects stay stable as capacity changes. The consistent hash ring maps those partitions to workers. NATS cluster membership independently governs stream replication and routing. A worker handoff must preserve the existing durable consumer and prevent two owners from independently committing outcomes for the same ingress.

Each feature gets its own tests and commit. The end-to-end acceptance checks use real broker processes. Benchmark results record both workload and execution environment.
