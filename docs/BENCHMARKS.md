# Benchmarks

## Isolated moderation

Run `pnpm benchmark:moderation` from the repository root. The [raw artifact](../benchmarks/results/moderation.json) contains three throughput trials per configuration, sample latency percentiles, construction time, and approximate retained JavaScript heap.

The run used Node.js 24.23.0 on Windows with an AMD Ryzen 7 7800X3D. Each configuration used 512 deterministic messages with 18.75% matches. The dictionary sizes were 100, 1,000, 10,000, and 50,000 phrases, and message lengths were 50, 128, 250, and 500 UTF-16 code units. All three baselines checked the same messages and verified the expected outcomes. The regex benefited from this dictionary's shared prefixes. Per-message timings include clock-read overhead, and retained heap deltas vary with garbage collection.

| Algorithm | Median messages/s at 50,000 phrases and 128 code units | p99 sample latency |
| --- | ---: | ---: |
| Repeated includes | 1,340 | 1,075.2 µs |
| Compiled regex | 2,150,981 | 0.8 µs |
| Aho–Corasick | 846,684 | 2.4 µs |

Aho–Corasick's three trials in that configuration ranged from 832,728 to 851,597 messages/s. Across all 16 workloads, the lowest Aho–Corasick median was 247,310 messages/s. These measurements cover the isolated boolean moderation check, including normalization.

## Ownership movement simulation

`pnpm benchmark:hash-ring` added a fifth worker to a ring with 128 virtual points per worker and evaluated 100,000 channel IDs. The channel-to-worker ring moved 19.668% of IDs. Assigning 64 stable logical partitions through the ring moved 17.259% of channel IDs. Modulo with the worker count as divisor moved 80.006%. The [raw artifact](../benchmarks/results/hash-distribution.json) includes the before and after distribution for each strategy. This benchmark models placement and does not send chat traffic.

## WebSocket connection and latency sweep

The lab used three Node.js gateway processes, one coordinator, four workers, and four Dockerized NATS brokers. JetStream used three replicas and the application used 64 logical partitions. The Windows host ran Node.js 24.23.0 on an AMD Ryzen 7 7800X3D. The generator and gateways shared the host.

Each run used 100 rooms, 100 publishers, and 100 scheduled sends per second. The generator started traffic after the connection ramp and recorded send-to-viewer latency with a monotonic clock. It correlated persisted send acknowledgments and observed stable message IDs with expected recipients in each room. [Machine-readable measurements](../benchmarks/results/live-chat.json) include exposure time, connection latency, CPU, RSS, and delivery counters.

| Viewers joined | Traffic duration | p50 | p95 | p99 | Unique viewer deliveries/s | Missing |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 5 s | 3.05 ms | 3.51 ms | 5.23 ms | 100 | 0 |
| 500 | 6 s | 3.07 ms | 3.57 ms | 4.51 ms | 500 | 0 |
| 1,000 | 7 s | 3.10 ms | 3.57 ms | 5.05 ms | 1,000 | 0 |
| 2,500 | 8 s | 3.14 ms | 3.67 ms | 9.80 ms | 2,500 | 0 |
| 5,000 | 10 s | 2.99 ms | 3.52 ms | 9.66 ms | 5,000 | 0 |
| 10,000 | 20 s | 3.26 ms | 3.98 ms | 15.65 ms | 10,000 | 0 |

The 10,000-viewer run recorded 2,000 persisted sends, 200,000 unique deliveries, zero duplicates, and zero disconnects. It reached 10,000 joined viewers in 21.88 seconds. Three gateways used 359.8 MiB peak aggregate RSS and 8.11 aggregate CPU seconds across the scrape window. The generator used 249.7 MiB peak RSS and 8.62 CPU seconds over the run.

The finished code was measured again with a 25-second ramp. All 10,000 viewers connected and all 200,000 expected deliveries arrived. The final run recorded 3.38 ms p50, 4.12 ms p95, and 12.15 ms p99. The three gateways used 384.3 MiB peak aggregate RSS. [Final run artifact](../benchmarks/results/final-websocket.json)

Reproduce the 10,000-viewer workload after starting the four-broker cluster and setting `NATS_URLS` and broker credentials:

```sh
pnpm benchmark:lab --clients 10000 --channels 100 --publishers 100 --messages-per-second 100 --duration 20 --ramp-up 25 --settle-seconds 15 --output benchmarks/results/websocket-10000.json
```

An existing deployment can use `pnpm benchmark:websocket --urls <comma-separated-urls>`. Configure the requested `load-N` rooms on each gateway and set the generator's JWT settings to match them. Separate processes can use different client offsets and report files. Each process measures delivery latency and expected recipients for the traffic it originates and the viewers it owns. Cross-process timestamps are not compared.

## Offered throughput and CPU profile

The throughput sweep used 500 viewers, 25 rooms, and 200 publishers, with a two-second connection ramp and eight seconds of traffic per run. All 500 viewers connected each time.

| Offered sends/s | Persisted sends/s | Unique viewer deliveries/s | Unconfirmed sends | Missing expected deliveries | p99 |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 100 | 2,000 | 0 | 0 | 4.40 ms |
| 500 | 500 | 10,000 | 0 | 0 | 33.49 ms |
| 2,000 | 1,225 | 24,499 | 6,198 | 0 | 1,548.75 ms |

All 196,000 expected deliveries from the 9,800 acknowledged sends arrived at the highest rate. The harness returned a nonzero status for the unconfirmed sends. This workload exceeded the latency and acknowledgment targets at 2,000 offered sends/s. The run measures the whole system with its default gateway controls and does not isolate broker capacity. [Throughput artifact](../benchmarks/results/throughput.json)

A Node.js CPU profile of the 500 sends/s generator recorded 2.92 seconds of active samples and 9.78 seconds of idle samples. The largest named JavaScript leaf frames were Node's timer handling and the WebSocket client's frame callback. The profile measures the generator process, while the throughput artifact records CPU and memory observations for the three gateways. [Generator profile summary](../benchmarks/results/generator-profile.json)

```sh
mkdir -p .local/profile
node --cpu-prof --cpu-prof-dir=.local/profile --env-file-if-exists=.env benchmarks/websocket/lab.ts load --clients 500 --channels 25 --publishers 200 --messages-per-second 500 --duration 8 --ramp-up 2 --settle-seconds 12 --output .local/throughput-500.json
```

Three eight-second Node inspector profiles sampled the gateways during a separate 500 sends/s run. The gateways delivered all 150,000 expected frames. Across the three profiles, socket `writev` was the largest active leaf frame at 1.10 seconds of 2.50 seconds total active sample time. Gateway code and NATS decoding each accounted for smaller shares. Aggregated idle samples totaled 21.66 seconds. The gateway scrape window recorded 6.25 aggregate CPU seconds and 371.0 MiB peak aggregate RSS. [Gateway profile summary](../benchmarks/results/gateway-profile.json)

To collect a profile against an existing lab, run a gateway with `node --cpu-prof --cpu-prof-dir=.local/profile --env-file-if-exists=.env apps/gateway/src/main.ts`, drive it with `pnpm benchmark:websocket`, and stop it gracefully to write the profile. The saved gateway summaries use timed profiler windows to separate steady traffic from startup and shutdown.

## Scaling and failures under traffic

The fault experiments scheduled 60 sends/s for 20 seconds with 25 rooms and 50 publishers. They used the same local three-gateway deployment.

| Experiment | Ownership or leader recovery | Persisted sends | Unique expected deliveries | Missing | Duplicates |
| --- | ---: | ---: | ---: | ---: | ---: |
| Add a fifth worker and broker | 4.33 s, 11 of 64 partitions moved | 1,200 | 24,000 | 0 | 0 |
| Kill a worker, default 30 s ack timeout | 6.37 s, 24 partitions moved | 1,200 | 20,112 | 0 | 0 |
| Kill a worker, 5 s ack timeout | 6.22 s, 24 partitions moved | 1,200 | 24,000 | 0 | 0 |
| Kill the outcome stream leader | 7.09 s, new leader elected | 1,025 | 20,500 | 0 | 0 |
| Kill and restart one gateway | 2.38 s until listening, including a 2 s outage | 1,139 | 22,780 | 0 | 0 |

In the first worker-kill run, 424 of 500 viewers connected. The other 76 connections returned Windows socket address-in-use errors after the sweep. Redelivery of outstanding ingress drove p99 to 26.86 seconds. A follow-up with three fixed gateway ports and `CHAT_ACK_WAIT_MS=5000` connected all 500 viewers and measured 5.10 seconds p99. This is a comparison of two runs that also differed in connected viewer count. The integration suite separately holds a real ingress delivery unacknowledged, closes the owning connection, and tests recovery through the same durable consumer.

Killing the broker caused 166 clients to disconnect and all 166 to resume. One send had an unconfirmed acknowledgment and 174 publisher slots fell while their client was unavailable. These are tracked separately from the 20,500 expected deliveries for persisted sends. The fault run exited nonzero to surface the unconfirmed send.

Restarting the gateway disconnected 167 of 500 viewers. All 167 resumed and recovered missed messages by sequence cursor. The other gateways continued serving traffic. The generator skipped 61 publisher slots during disconnects, and every one of its 1,139 sends was acknowledged. Including replay, p99 was 2.58 seconds. [Gateway restart artifact](../benchmarks/results/gateway-restart.json)

Set `BENCHMARK_COMPOSE_PROJECT` to your local Compose project to let the scaling scenario start a fifth broker or the broker failure scenario terminate and restore the stream leader. Use the same workload flags as above with `pnpm benchmark:rebalance`, `pnpm benchmark:failure`, or `pnpm benchmark:broker-failure`. Set `BENCHMARK_GATEWAY_BASE_PORT` to an available starting port to use three consecutive fixed gateway ports. `pnpm benchmark:summarize <report paths>` exports a compact JSON record of the reports.

```sh
pnpm benchmark:gateway-restart --clients 500 --channels 25 --publishers 50 --messages-per-second 60 --duration 20 --ramp-up 2 --settle-seconds 20 --output benchmarks/results/gateway-restart-latest.json
```

`pnpm benchmark:all` runs the moderation, hash-ring, live scaling, worker failure, gateway restart, and 10,000-viewer workloads in sequence. It adds the broker failure scenario when `BENCHMARK_COMPOSE_PROJECT` is set. The live runs write separate `*-latest.json` reports.
