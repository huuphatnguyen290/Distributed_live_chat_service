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
