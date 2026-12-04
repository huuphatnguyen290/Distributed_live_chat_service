# 25 technical interview questions

These answers describe the implementation and the evidence from the local lab. Start with the [learning guide](LEARNING_GUIDE.md) for foundational topics or the [benchmark guide](BENCHMARKS.md) for the commands and workload parameters.

## 1. What happens when someone sends a chat message?

The gateway validates the JSON frame and checks the session identity, room scope, room membership, and rate limits. It derives a stable message ID and publishes to the channel’s logical ingress partition. The worker pulls the entry, makes a moderation decision, and writes the outcome under its current fence. JetStream republishes the committed outcome and each interested gateway sends the result to its own viewers. The worker acknowledges the ingress record after an outcome exists. [Delivery sequence](DISTRIBUTED_SYSTEMS.md#delivery-contract)

## 2. Why use WebSockets for the chat path?

A chat UI needs to send commands and receive events independently. A WebSocket upgrades an HTTP connection and allows both sides to send frames over the same long-lived TCP session. It removes the repeated HTTP exchanges that polling would introduce. Each open socket still consumes resources. The gateway maintains a communication heartbeat, caps its accepted connections, and separates one viewer’s outbound congestion from the room. [WebSocket handler](../apps/gateway/src/server.ts)

## 3. How does the gateway authorize a browser?

The gateway checks the browser origin before upgrading. Afterward, it verifies a JWT and uses its claims to establish the session identity and room scope. A token with access to a room still needs to join that room before sending. Separately, the protocol parser validates the shape and size of every command. Origin checking protects the browser upgrade boundary. Token verification and membership checks govern the current session’s operations. [Authorization](../apps/gateway/src/auth.ts), [gateway](../apps/gateway/src/server.ts)

## 4. How can Node.js serve many clients on one event loop?

The gateway schedules asynchronous socket and broker I/O on a shared JavaScript event loop. Its per-socket command queue preserves the order of authentication, joins, and subsequent commands. While one queue waits for I/O, other queues can progress. Synchronous JSON serialization and large broadcasts still share execution time on that process. Several gateway processes spread CPU work across cores. [Gateway implementation](../apps/gateway/src/server.ts)

## 5. What is the distinction between gateway, worker, coordinator, and broker scaling?

Gateways hold socket connections and fan out to local viewers. Workers own partitions and process ingress. The coordinator decides desired placement. NATS delivers messages and JetStream persists and replicates them. Adding a gateway can help with connection or fan-out pressure. Adding a worker can help when busy partitions can be moved to spread lag. Adding brokers changes the infrastructure serving the streams. A single hot partition can remain a bottleneck because its durable consumer processes one outstanding message at a time. [Role separation](ARCHITECTURE.md)

## 6. Why does the service use both Core NATS and JetStream?

JetStream supplies durable ingress, explicit acknowledgments, retained outcomes, and ownership metadata. Core NATS provides a live notification after JetStream commits an outcome. Disconnected subscribers can miss a live event. The gateway can recover retained accepted outcomes by reading from the stream using the client’s cursor. This design gives recovery a durable source and keeps the active fan-out path simple. [Broker wiring](../packages/nats-client/src/index.ts), [replay backend](../apps/gateway/src/nats-backend.ts)

## 7. What does a persisted acknowledgment promise?

It reports that JetStream accepted and acknowledged the ingress write. The worker’s moderation decision and every viewer’s receipt are later milestones. The sender can observe a live result before its ingress acknowledgment because these paths progress independently. A lost connection before the acknowledgment leaves the client unsure whether the write completed. The same request ID lets a retried submission refer to the original message. [Message protocol](MESSAGE_PROTOCOL.md)

## 8. How are at-least-once processing and at-most-once live notification combined?

Ingress uses a durable pull consumer. An outstanding item can be redelivered if its acknowledgment expires. Because processing can repeat, an outcome has a stable message subject and is persisted before the worker acknowledges. The live notification uses Core NATS and has no per-viewer broker acknowledgment after delivery to gateways. Replay can recover retained results after a gap. The end-to-end contract is bounded by retention, replay limits, and the client’s cursor. [Delivery contract](DISTRIBUTED_SYSTEMS.md#delivery-contract)

## 9. How does the service handle a worker crash after it persists an outcome?

The durable consumer can redeliver the ingress if the old worker never acknowledged it. The replacement worker derives the same outcome subject. A repeat publish can be deduplicated or rejected by the retained subject’s single-record limit. If the original outcome exists, the worker treats the durability step as complete and can acknowledge ingress. That makes the retry safe even if rolling over ownership took longer than the ingress publish deduplication window. [Outcome persistence](../packages/nats-client/src/ownership.ts), [worker acknowledgment](../apps/chat-worker/src/worker.ts)

## 10. How are request IDs, message IDs, and sequences different?

A request ID is chosen by the client and reused only to retry that submission. The gateway derives a stable message ID from the authenticated user ID, channel ID, and request ID. An outcomes sequence is assigned by JetStream when it appends a stream record. Message IDs provide identity for deduplication and tracking. Sequences identify stream position for replay. A room’s observed sequences can have gaps because the stream contains outcomes and ownership records for other partitions. [Gateway message IDs](../apps/gateway/src/server.ts), [wire protocol](MESSAGE_PROTOCOL.md)

## 11. Why use fixed logical partitions with a consistent hash ring?

Hashing a channel into one of 64 logical partitions preserves the ingress subject and the durable cursor while worker count varies. The ring separately hashes each logical partition to a worker. Adding a worker moves the ranges its points capture. Other ranges keep their workers. In the simulation, fixed partitions placed by the ring moved 17.259% of 100,000 channel IDs during scale-out. Using the worker count as the divisor changed the remainder for 80.006% of channel IDs. [Consistent hashing](CONSISTENT_HASHING.md), [placement benchmark](BENCHMARKS.md#ownership-movement-simulation)

## 12. What do virtual points solve, and what skew remains?

Several hashed points per worker give it ranges across the ring. The default is 128 points per worker. Lookup binary-searches the sorted points, so more points improve the opportunity for balance at the cost of more memory and ring rebuild work. Equal partition counts can coexist with heavy traffic skew when one channel is especially popular. Per-partition consumer lag helps identify that skew. [Hash ring implementation](../packages/consistent-hashing/src/index.ts)

## 13. Why are the desired placement plan and ownership records separate?

The plan coordinates the next assignment across workers. It can be published before the existing owner finishes outstanding work. The ownership record grants the enforceable fence only after a worker claims the partition with compare-and-set. During a graceful handoff, the planned worker may differ from the active owner while the old worker drains. This distinction also gives operators a way to tell placement intent from handoff progress. [Placement and registration](../packages/nats-client/src/control.ts), [managed worker](../apps/chat-worker/src/managed.ts)

## 14. How does fencing stop a stalled worker from corrupting an outcome?

If a worker pauses, another can take ownership after the original lease expires. The new owner appends a new ownership record and therefore obtains a higher fence sequence. The old worker’s outcome publish still carries its previous fence. JetStream compares it against the latest ownership sequence as part of the publish, closing the race between a separate ownership check and the write. The old worker can stop processing once its attempted write is fenced. [Fence implementation](../packages/nats-client/src/ownership.ts), [ownership tests](../packages/nats-client/src/ownership.test.ts)

## 15. How do graceful and abrupt worker handoffs differ?

During a graceful handoff, the old owner stops pulling, waits for its current processing, and releases ownership. The next owner resumes the same durable consumer. After a crash, the coordinator may wait for the registration to expire and the new owner can claim without the old worker’s cooperation. An outstanding ingress still needs to reach its acknowledgment timeout before JetStream redelivers it. The measured time to change ownership can therefore be shorter than the time to deliver a previously interrupted message. [Partition migration](DISTRIBUTED_SYSTEMS.md#how-a-partition-moves), [abrupt recovery test](../apps/chat-worker/src/abrupt-recovery.test.ts)

## 16. What happens when the broker hosting the outcome leader stops?

JetStream can elect another leader if the affected replica group retains quorum. Applications may lose broker connections or see timeouts during election. The tested local configuration started with four brokers and three replicas per application stream. In the recorded leader-kill experiment, the outcome stream elected a new leader in 7.09 seconds. All 166 disconnected clients resumed and 20,500 expected deliveries for acknowledged sends arrived. One send remained unconfirmed. [Broker fault results](BENCHMARKS.md#scaling-and-failures-under-traffic)

## 17. How does replay close the gap between catching up and receiving live frames?

The gateway starts listening to the room’s live subject before reading the retained history. It buffers live frames for that socket while replay reads after the client’s last sequence. History is bounded by the observed stream position and the replay count, time, and bytes. Once history has been sent, the gateway drains the buffered events and suppresses frames with sequences it already sent for the room. A cursor that falls outside retained history gets an error. [Resume path](../apps/gateway/src/server.ts), [history read](../apps/gateway/src/nats-backend.ts)

## 18. How does the service protect a room from a slow viewer?

The gateway checks a socket’s buffered outbound bytes before sending. Once the cap would be exceeded, it closes that socket while the room’s other sockets continue receiving. The client can reconnect and replay retained messages within the server’s bounds. Upstream, token buckets limit admitted sends and each partition’s pull consumer restricts in-flight work. This shares the cost of overload across explicit limits and keeps a single slow socket from forcing an unbounded memory queue. [Gateway buffer and flow control](../apps/gateway/src/server.ts)

## 19. Why is Aho–Corasick appropriate for moderation?

It builds a trie once and uses failure links to reuse work after a mismatch. Output links let one pass report overlapping matches. The automaton supports finding all matches or stopping after the first. Matching all patterns after normalization takes O(n + z) amortized time for text length n and z reported matches. The benchmark puts this claim in context. The compiled regex was faster on the supplied shared-prefix dictionary even though the automaton exceeded the project’s isolated throughput target. [Matcher behavior](AHO_CORASICK.md), [benchmark baselines](BENCHMARKS.md#isolated-moderation)

## 20. How do normalization and replacement affect correctness?

The matcher applies NFKC, lowercases the string, and applies NFKC again. Matches refer to the resulting UTF-16 text, so their offsets cannot always map directly to the original characters. Replacement merges adjacent or overlapping matches and applies the replacement to normalized text. A result above the byte limit is blocked. This makes the matching and replacement consistent, while substring matching and normalization can change what users consider an exact word match. [Normalization and offsets](AHO_CORASICK.md), [automaton implementation](../packages/aho-corasick/src/index.ts)

## 21. What does the isolated moderation benchmark establish?

For 50,000 phrases and 128 code-unit messages with 18.75% matches, the automaton’s median throughput was 846,684 messages/s across three trials. This measured normalized boolean screening on the specified Windows host and Node version. The result excludes network transport, JetStream replication, and viewer fan-out. The repeated `includes` baseline was slower, and the compiled regex was faster on this dictionary. Compare all three on new input distributions before generalizing. [Moderation results](BENCHMARKS.md#isolated-moderation)

## 22. How do you calculate expected chat fan-out in a load test?

For each acknowledged workload submission, record the expected set of local viewer slots for its channel. Use the stable message ID to correlate a received frame with the submitted entry, and use the viewer slot to identify one expected copy. An already-seen slot is a duplicate. A missing expected slot remains missing at the end of the observation period. Rejected and unconfirmed submissions need separate accounting because their delivery contract differs. [Delivery tracker](../benchmarks/websocket/tracker.ts)

## 23. What exactly did the 10,000-viewer benchmark measure?

The generator joined 10,000 viewers across 100 rooms using three gateway processes on the same Windows host. It sent 100 messages/s for 20 seconds after the connection ramp and observed 2,000 persisted sends and 200,000 unique viewer copies. Send-to-viewer p99 was 15.65 ms, with zero observed missing or duplicate copies for that workload. The result characterizes a short, local run under the documented conditions. [Environment and reproduction](BENCHMARKS.md#websocket-connection-and-latency-sweep)

## 24. How would you find the cause of a p99 regression?

First identify whether the test measured socket connection, publish acknowledgment, or full delivery. Compare the same room sizes and input rate across runs. Rising consumer lag with steady gateway buffering points toward worker or broker pressure. Rising outbound buffering with steady ingress suggests socket fan-out pressure. Increase realism by checking CPU, memory, event-loop stalls, broker health, and generator throughput in the same interval. Aggregate common histogram buckets before calculating fleet percentiles. [Benchmark data collection](../benchmarks/websocket/load.ts), [histogram guidance](https://prometheus.io/docs/practices/histograms/)

## 25. What changes would you make before running a larger public deployment?

Start with the deployment’s goals and failure model. Define availability and latency targets and a retention window that covers realistic reconnects. Run longer tests with independent distributed generators and skewed rooms. Protect credentials and metrics, provision TLS and suitable broker access policies, and test backup and recovery. Inspect per-partition lag and lease behavior under broker and coordinator failures. Test the impact of rate limits across gateways, since gateway-local limits are enforced independently. [Architecture and limits](ARCHITECTURE.md), [measured failure behavior](DISTRIBUTED_SYSTEMS.md#failure-behavior)
