# Learn distributed systems through live chat

Each chapter follows a single chat message through one part of the service. Start with the [wire protocol](MESSAGE_PROTOCOL.md), then keep the [architecture diagram](ARCHITECTURE.md) open while following the source links. The [interview questions](INTERVIEW.md) provide longer answers, and the [delivery and recovery guide](DISTRIBUTED_SYSTEMS.md) gives a failure timeline for each durable step.

## 1. TCP connections

TCP gives two endpoints a reliable, ordered stream of bytes. A handshake opens the connection, sequence numbers let receivers reassemble bytes in order, and retransmission repairs losses while the connection survives. Applications add their own framing to recover messages from that stream. [TCP standard](https://datatracker.ietf.org/doc/html/rfc9293)

Every viewer holds a TCP connection that the gateway uses for WebSocket frames. The gateway caps its connections and checks for dead peers with ping and pong. A reliable transport still consumes memory and file descriptors per connection, and a missing segment can delay later bytes while TCP repairs the gap. [Gateway connection handling](../apps/gateway/src/server.ts)

**Interview prompt** Can the application infer that a viewer read a chat message from a TCP acknowledgment? What would the application need to add?

## 2. HTTP and WebSockets

HTTP typically pairs a request with a response. The gateway accepts an HTTP upgrade at `/ws`, then uses framed messages over a full-duplex connection. A viewer can send a command while the server sends a broadcast. The service uses regular HTTP for room discovery and monitoring. [WebSocket standard](https://www.rfc-editor.org/rfc/rfc6455.html)

The upgrade handler checks the browser origin before creating the socket. The connection then authenticates with a JWT inside a WebSocket frame, and the gateway validates every command against a schema. A long-lived connection avoids repeated polling and requires explicit decisions about timeouts, reconnects, and slow consumers. [Upgrade handler](../apps/gateway/src/server.ts), [message validation](../packages/protocol/src/index.ts)

**Interview prompt** Why does a permitted browser origin still need a valid JWT, and why should a gateway check both?

## 3. Node.js event loop and asynchronous I/O

The event loop runs JavaScript callbacks while the runtime and operating system handle pending I/O. A gateway can wait on a JetStream publish and receive events from other viewers during that wait. Long synchronous work occupies the JavaScript thread and delays unrelated events. [Node.js event loop](https://nodejs.org/learn/asynchronous-work/event-loop-timers-and-nexttick)

In the gateway, each socket’s promise chain orders its own commands while independent sockets keep processing. The broker submit call yields at `await`. The socket fan-out loop and JSON serialization stay on the event loop, so large bursts of local fan-out still need CPU time and show up in tail latency. [Gateway send and receive paths](../apps/gateway/src/server.ts)

**Interview prompt** Why can p99 get worse while average CPU across the machine appears low?

## 4. Concurrency and parallelism

Concurrent tasks can make progress during overlapping time periods. Parallel tasks execute at the same instant on separate resources. One gateway interleaves thousands of socket sessions. Separate gateway and worker processes can also run on different cores.

Within a partition, the durable consumer limits outstanding work to one message. Workers can process separate partitions concurrently, and separate processes can execute moderation in parallel. A larger partition count offers more independent work while adding consumer and coordination overhead. [Worker loop](../apps/chat-worker/src/worker.ts), [consumer configuration](../packages/nats-client/src/index.ts)

**Interview prompt** Which forms of concurrency are limited by a single hot partition, and which are unaffected?

## 5. Publish and subscribe

A publisher sends to a named subject. Subscribers get matching events through the broker, allowing an outcome producer to publish once without tracking which gateways hold interested viewers.

An outcome is republished to `chat.live.<channel>.<messageId>`. A gateway subscribes when its first local viewer joins and unsubscribes after the last leaves. The gateway fans each notification out to its own viewers. The reduced broker fan-out saves network work, while connection-local delivery remains proportional to the size of the room. [Room subscriptions](../apps/gateway/src/rooms.ts), [NATS gateway backend](../apps/gateway/src/nats-backend.ts)

**Interview prompt** What happens to broker subscriptions when all viewers of a room leave one gateway while viewers remain on a second gateway?

## 6. Distributed message brokers

A distributed broker runs on several server processes and routes traffic between clients. JetStream places replicated state for streams and consumers within the cluster. This lets the chat service keep accepting work through supported broker failures when the relevant groups retain quorum.

The included lab uses four NATS servers and a replication factor of three for the application streams. A stream’s elected leader can change during a broker failure. Replication increases storage and network work, and a cluster can briefly lose availability while electing a leader. [Broker configuration](../docker-compose.yml), [stream configuration](../packages/nats-client/src/index.ts), [NATS clustering](https://docs.nats.io/learn/clustering/)

**Interview prompt** Why do four broker processes and three stream replicas describe different properties of the deployment?

## 7. Core NATS and JetStream

Core NATS connects live publishers and subscribers. JetStream adds persisted streams, publish acknowledgments, consumer state, and replay. The service stores ingress and outcomes in JetStream and uses Core NATS for the live signal that fans out committed results. [JetStream overview](https://docs.nats.io/concepts/jetstream)

A disconnected gateway can miss the live signal and later read retained outcomes. A successful durable publish costs a server acknowledgment and storage capacity. Keep that cost on the parts of the path that need recovery and keep the live subscriber path lightweight. [NATS stream setup](../packages/nats-client/src/index.ts), [viewer replay](../apps/gateway/src/nats-backend.ts)

**Interview prompt** What would a disconnected viewer lose if the service used Core NATS for both live delivery and history?

## 8. Horizontal and vertical scaling

Vertical scaling gives an existing machine more resources. Horizontal scaling adds instances. Additional gateways can serve more sockets, and additional workers can take ownership of more partitions. These roles can be scaled independently because they communicate through the broker.

The coordinator balances logical partition placement when a worker joins. A single hot channel maps to one partition, so its worker’s processing capacity sets the ceiling for that channel. Use connection counts and delivery throughput to diagnose gateway pressure, and consumer lag to diagnose worker pressure. [Placement coordinator](../packages/nats-client/src/control.ts), [benchmark experiments](BENCHMARKS.md)

**Interview prompt** What measurements would you use to decide between adding a gateway and adding a worker?

## 9. Consistent hashing

Consistent hashing maps keys to points on a circular space and assigns each key to the first worker point at or clockwise from its position. Inserting a worker changes the ranges its points take from nearby owners. The rest keep their assignments.

The application hashes a channel ID to a fixed logical partition first. It hashes the partition to a worker through the ring. Membership changes therefore move processing ownership while the same channel continues to use the same durable partition subject. Changing `CHAT_PARTITIONS` changes the routing contract and requires a migration. [Ring implementation](../packages/consistent-hashing/src/index.ts), [partition mapping](CONSISTENT_HASHING.md)

**Interview prompt** Why does the service use a fixed divisor to choose a partition while avoiding a variable worker-count divisor for placement?

## 10. Virtual nodes

A virtual node is one point on the ring associated with a physical worker. Hashing several points per worker distributes its ranges across the keyspace and reduces the chance that one unusually large range dominates placement.

The ring defaults to 128 points per worker and supports weighted workers by allocating more points for greater weight. More points increase metadata and ring rebuild work. A good partition-count distribution can still hide one busy room whose input dominates a worker’s traffic. [Virtual-point construction](../packages/consistent-hashing/src/index.ts), [placement simulation](BENCHMARKS.md#ownership-movement-simulation)

**Interview prompt** When would 128 virtual points still produce an uneven production workload?

## 11. Partition ownership

An owner is the worker incarnation authorized to produce outcomes for a partition. Its incarnation token identifies a specific process, including after a restart with the same configured worker ID.

Each claim appends a record to the outcomes stream. Its sequence is the fence used on future writes. JetStream compares that fence to the partition’s latest ownership record at write time. A live handoff drains the old pull consumer before release. An expired worker can be replaced without its cooperation, and a worker whose fence changes has its late writes rejected. [Ownership records](../packages/nats-client/src/ownership.ts), [worker handoff](../apps/chat-worker/src/managed.ts)

**Interview prompt** Why is checking ownership at the time a message is pulled insufficient for a paused worker?

## 12. Distributed coordination

A coordinator decides desired placement from worker registrations. Workers renew keys with a broker-managed expiration. The coordinator uses compare-and-set to publish a revised plan only if its observed revision is still current.

The desired plan and the latest ownership record answer different questions. A plan directs a worker to acquire a partition. The ownership record grants the fence only after a successful claim. A stalled coordinator can delay changes while owners with valid fences continue processing. Shorter heartbeat expiration speeds detection and makes the system more sensitive to pauses. [Placement and registration](../packages/nats-client/src/control.ts), [NATS KV documentation](https://docs.nats.io/learn/key-value/)

**Interview prompt** How would you investigate a partition whose desired worker differs from its actual owner?

## 13. At-most-once and at-least-once delivery

At-most-once delivery allows a message to be missed without redelivery. At-least-once delivery permits redelivery until a message is acknowledged within the system’s retention and recovery bounds. A single end-to-end flow can use both approaches.

Workers use a durable ingress consumer and acknowledge after writing an outcome. An outage before acknowledgment can cause a repeat. The live broadcast uses Core NATS and can be missed during disconnection. A viewer may recover a retained accepted outcome using replay. Recovery depends on retention, cursor validity, and bounded replay capacity. [Delivery stages](DISTRIBUTED_SYSTEMS.md#delivery-contract), [NATS pull consumers](https://docs.nats.io/learn/jetstream/pull-consumers)

**Interview prompt** If a worker persists an outcome and crashes just before acknowledgment, which steps can repeat and which state remains stable?

## 14. Idempotency and deduplication

An idempotent operation has the same meaningful effect when retried. Deduplication is one technique for implementing it and needs an identity and a lifetime for that identity.

The gateway derives a stable ID from the authenticated user, channel, and request ID. JetStream deduplicates ingress within its configured window, and the worker writes at most one retained outcome per message subject. An original publish can succeed even if the client misses its acknowledgment. Retrying the same submission with the same request ID lets broker and worker records refer to the same message. [ID derivation](../apps/gateway/src/server.ts), [outcome publication](../packages/nats-client/src/ownership.ts)

**Interview prompt** Why should clients reuse a request ID for a retry and generate a new one for a distinct message?

## 15. Backpressure

Backpressure keeps a fast producer from accumulating unlimited work when a consumer slows. A system can cap in-flight work, bound a queue, reject work, or disconnect a client as it approaches its limit.

The gateway uses local token buckets, frame limits, per-connection processing bounds, and a cap on buffered outbound bytes. Slow sockets close and can recover from retained outcomes. JetStream limits each pull consumer’s outstanding work, and streams have bounded storage. The trade-off is visible under overload as rate limits, slower delivery, or reconnects. [Gateway limits](../apps/gateway/src/server.ts), [token buckets](../packages/rate-limiter/src/index.ts), [stream and consumer limits](../packages/nats-client/src/index.ts)

**Interview prompt** Why can disconnecting a slow viewer protect the rest of its room, and what happens if the viewer cannot complete bounded replay?

## 16. Tries and Aho–Corasick

A trie stores shared pattern prefixes once. Aho–Corasick combines that trie with failure links so a mismatch can continue from the longest useful suffix. Output links report matches for patterns ending at the same position, including overlapping matches.

The service builds one automaton for the configured phrase dictionary and reuses it for incoming messages. It normalizes text with NFKC and lowercases it. Matches index normalized UTF-16 text, and replacement can alter the delivered text’s normalization and case when a match occurs. Broad substring matching improves coverage and can produce false positives. [Matcher source](../packages/aho-corasick/src/index.ts), [matching behavior](AHO_CORASICK.md)

**Interview prompt** Walk through the matches for `ushers` when the dictionary contains `she`, `he`, and `hers`. Why does a trie alone need additional work?

## 17. Algorithm complexity

Complexity describes growth as inputs increase. Here it helps explain the cost of matching longer messages, increasing the phrase dictionary, adding virtual points, and delivering to larger rooms.

After normalization and construction, Aho–Corasick finds all matches in O(n + z) amortized time for n text code units and z matches. Ring lookup is O(log v) over v sorted points after hashing the key. Fan-out takes O(r) sends for r local recipients. Large constants and workload shape matter. In the supplied shared-prefix benchmark the compiled regex had higher isolated throughput than the automaton. [Matcher notes](AHO_CORASICK.md), [benchmark evidence](BENCHMARKS.md#isolated-moderation)

**Interview prompt** Which term dominates when a single accepted message fans out to 10,000 viewers? Why can a benchmark favor an algorithm with a different complexity profile?

## 18. Latency percentiles

p99 is the latency at or below which approximately 99 percent of observations fall. It exposes part of the slow tail that an average can hide. A percentile is meaningful when the measurement states the request population, interval, and start and end points.

The load test uses a monotonic clock and measures send-to-viewer time from one generator. Its largest run observed 15.65 ms p99 across 200,000 deliveries. A durable ingress acknowledgment is a different milestone. To combine independent latency samples, aggregate compatible histogram buckets or the original observations before recomputing a percentile. [Delivery tracker](../benchmarks/websocket/tracker.ts), [Prometheus histogram guidance](https://prometheus.io/docs/practices/histograms/)

**Interview prompt** Why does averaging two gateways’ p99 values usually produce the wrong fleet p99?

## 19. Load testing

A load test exercises a defined workload and checks correctness as well as speed. Describe connected viewers, publishers, rooms, incoming rate, ramp duration, measurement duration, and infrastructure. A viewer delivery is one copy sent to one expected recipient, so fan-out produces more deliveries than incoming messages.

The lab starts traffic after a connection ramp. It associates each persisted send with expected recipients and checks observed IDs for missing and duplicate deliveries. The 10,000-viewer run sent 100 messages/s into 100 rooms and observed approximately 10,000 viewer deliveries/s. One generator shared the lab host with the gateway processes, so the result characterizes that measured environment. [Load options](../benchmarks/websocket/options.ts), [lab orchestration](../benchmarks/websocket/lab.ts), [reproduction commands](BENCHMARKS.md)

**Interview prompt** How would you design a test to distinguish a slow load generator from a saturated gateway?

## 20. Observability and fault tolerance

Observability helps infer internal behavior from signals such as counts, latency, logs, and resource usage. Fault tolerance is the ability to keep meeting an explicit contract after failures or recover within known bounds. Improving one requires measuring the other under controlled failure.

Start with gateway connection, ingress, delivery, and buffering metrics. Correlate a lagging partition with the coordinator’s desired plan, its active owner, and outstanding consumer work. The broker-leader experiment lost no expected deliveries for persisted sends after recovery and recorded one unconfirmed send. The distinction helps identify transport interruption separately from confirmed message loss. [Gateway metrics](../apps/gateway/src/server.ts), [fault experiments](BENCHMARKS.md#scaling-and-failures-under-traffic)

**Interview prompt** When every viewer reconnects after an outage, what additional checks establish recovery and message delivery correctness?
