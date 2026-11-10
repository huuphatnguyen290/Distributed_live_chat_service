# Distributed Live Chat Service

A TypeScript livestream chat system with three WebSocket gateways, durable NATS JetStream delivery, fenced worker handoff, and a live React dashboard. Each gateway subscribes only to rooms with local viewers.

## Run the full demo

Install with `pnpm install --frozen-lockfile`. Copy `.env.example` to `.env` and set `JWT_SECRET`, `NATS_PASSWORD`, `NATS_ROUTE_PASSWORD`, and `GRAFANA_ADMIN_PASSWORD` to separate random values. Then start and verify the stack.

```sh
pnpm stack:up
pnpm stack:smoke
```

Open the [dashboard](http://127.0.0.1:8088) and select **Live Chat**. Generate a token with `pnpm --silent token alice Alice general` and paste it into the session token field. Open another tab and use a different user ID to exchange messages. See the [deployment guide](docs/DEPLOYMENT.md) for Grafana, the lightweight environment, and scaling commands.

![System overview of the running local cluster](docs/images/system-overview.png)

See the verified [live chat](docs/images/live-chat.png), [cluster](docs/images/distributed-cluster.png), and [benchmark](docs/images/benchmarks.png) views.

## Run the gateway

Use Node.js 24 and pnpm 10. Install with `pnpm install --frozen-lockfile`, copy `.env.example` to `.env`, and set `JWT_SECRET` to a random value of at least 32 characters. You can generate one with:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
pnpm dev
```

The default gateway listens at `ws://127.0.0.1:8080/ws`. `GET /healthz` reports liveness and `GET /channels` returns the configured rooms and local viewer counts. Authentication uses an HS256 JWT with matching issuer and audience, a subject, an expiration, a display name in `username`, and a `channels` claim listing authorized room IDs or containing `"*"`.

The in-memory gateway uses per-user, per-connection and per-channel message limits, concurrent connection caps, heartbeat, and a byte limit on outgoing WebSocket buffers. Reaching the outgoing byte limit closes the socket. Room state and accepted chat are held in process memory.

To chat from a terminal, mint a local token and run the client. Open a second terminal with a different user ID to see both directions.

```sh
export CHAT_TOKEN="$(pnpm --silent token alice Alice general)"
pnpm chat general
```

On PowerShell, set the token with `$env:CHAT_TOKEN = pnpm --silent token alice Alice general`. The client reconnects with backoff and rejoins the room. Durable backends can replay missed frames from the client's last cursor.

Run `pnpm check` for lint, strict type checking, and automated tests. See the [wire protocol](docs/MESSAGE_PROTOCOL.md).

## Run services separately

Set `NATS_PASSWORD` and `NATS_ROUTE_PASSWORD` in `.env` to separate random hex strings. Run `docker compose up -d --wait` to start the brokers. Each broker has persistent JetStream storage, authenticated client and route ports, and a loopback-only monitoring endpoint. The client ports on the host are 4222 through 4225. Monitoring is available at `/healthz`, `/routez`, and `/jsz` on ports 18222 through 18225.

To enable distributed chat, set `NATS_URLS=nats://127.0.0.1:4222,nats://127.0.0.1:4223,nats://127.0.0.1:4224,nats://127.0.0.1:4225` in `.env`. Run `pnpm nats:setup` to provision the replicated streams, then run `pnpm coordinator` and `pnpm worker` in separate terminals. Start two gateways with `pnpm dev` and `PORT=8081 pnpm dev`. On PowerShell, set `$env:PORT = '8081'` in the second gateway's terminal before starting it.

Run clients against different gateways with `pnpm chat general ws://127.0.0.1:8080/ws` and `pnpm chat general ws://127.0.0.1:8081/ws`. See the [architecture](docs/ARCHITECTURE.md) for subjects, retention, acknowledgment stages, and replay, and the [channel administration guide](docs/CHANNELS.md) for authenticated room and policy updates.

One worker can own all 64 logical partitions. Add capacity by starting another `pnpm worker` with a distinct `WORKER_ID`, for example `WORKER_ID=worker-2 pnpm worker` or `$env:WORKER_ID = 'worker-2'; pnpm worker` on PowerShell. On graceful shutdown, a worker finishes the ingress it is processing and releases its partitions. If a worker dies, its heartbeat expires and a new owner fences its old writes.

When upgrading from the initial static worker deployment, stop the old workers first and rerun `pnpm nats:setup` before starting the coordinator and managed workers. Start all services in a namespace with the same `CHAT_PARTITIONS` and coordination settings.

With the cluster running, run `RUN_NATS_TESTS=1 pnpm test --maxWorkers 1` to exercise durable delivery, replay, fencing, and worker handoff. Set `NATS_USERNAME`, `NATS_PASSWORD`, and `NATS_URLS` in the shell first. On PowerShell, set `$env:RUN_NATS_TESTS = '1'` and run `pnpm test --maxWorkers 1`. Running one test file at a time keeps temporary replicated streams within broker storage limits.

## Measured performance

The final three-gateway run held **10,000 simultaneous viewers** for a 20-second measurement at 100 input messages/s. All 200,000 expected deliveries arrived, with **12.15 ms p99** latency. A separate live run added a fifth worker and broker and delivered all 24,000 expected messages while ownership moved.

The TypeScript Aho–Corasick implementation screened **846,684 messages/s** at the median on an isolated workload with 50,000 phrases and 128 UTF-16 code units per message.

Run `pnpm benchmark:lab` against a running local broker cluster, or `pnpm benchmark:websocket --urls ws://127.0.0.1:8080/ws` against an existing chat deployment. The latter workload uses rooms named `load-0`, `load-1`, and so on. See the [benchmark guide](docs/BENCHMARKS.md) for commands, fault results, and measurement limits.

Set `METRICS_ENABLED=true` to expose Prometheus-format connection, delivery, ingress, buffering, CPU, and memory measurements at `GET /metrics`.

## Project guides

- [Final project report and evidence-backed résumé bullets](docs/PROJECT_REPORT.md)
- [Architecture and durable delivery](docs/ARCHITECTURE.md)
- [Distributed systems and failure behavior](docs/DISTRIBUTED_SYSTEMS.md)
- [Learning guide from TCP through failover](docs/LEARNING_GUIDE.md)
- [25 technical interview questions and answers](docs/INTERVIEW.md)
