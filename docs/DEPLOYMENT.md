# Local deployment

Use Node.js 24, pnpm 10, and Docker Compose. Install dependencies with `pnpm install --frozen-lockfile` and copy `.env.example` to `.env`. Generate separate random secrets for JWT signing, NATS clients, NATS routes, and Grafana. To enable channel administration, generate a separate `CHANNEL_ADMIN_TOKEN` of at least 32 characters. The command below emits one random hex value each time it runs.

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

## Start the full stack

```sh
pnpm stack:up
pnpm stack:smoke
```

| Address | Service |
| --- | --- |
| `http://127.0.0.1:8088` | Dashboard and NGINX WebSocket edge |
| `http://127.0.0.1:8088/api/overview` | Cached cluster overview |
| `http://127.0.0.1:9090` | Prometheus |
| `http://127.0.0.1:3000` | Grafana with the provisioned Distributed Live Chat dashboard |

Grafana uses `admin` with the value of `GRAFANA_ADMIN_PASSWORD` from the first initialization of its volume. Prometheus scrapes gateway, coordinator, and worker metrics. NGINX proxies WebSocket connections to three gateways using least-connections balancing. The gateways trust the client-address header only in the Compose deployment, where NGINX sets it and the gateway ports are private. If you change the edge port or hostname, add that browser origin to `WS_ORIGINS`.

To try live chat, mint two development tokens and paste one into each browser session. Both clients can join `general` and exchange messages.

```sh
pnpm --silent token alice Alice general
pnpm --silent token bob Bob general
```

`pnpm stack:down` stops the services and preserves the named volumes. The full stack binds its public ports to loopback. An internet-facing rollout requires TLS, controlled access to the operational endpoints, an appropriate credential and token-issuance model, and brokers deployed across independent fault domains.

## Add a fifth worker and broker

```sh
docker compose -f docker-compose.yml -f docker-compose.full.yml --profile scale up -d nats-5 worker-5
```

The new worker registers automatically. The existing gateways and workers continue using their current connections. To include the new node in Prometheus and the operations view, add the monitoring override and recreate only the coordinator and Prometheus.

```sh
docker compose -f docker-compose.yml -f docker-compose.full.yml -f docker-compose.scale.yml --profile scale up -d --no-deps coordinator prometheus
```

After a short sampling interval, the cluster view shows the new broker and worker. Bringing down the worker with `docker compose stop worker-5` drains the partitions it owns. Use the same Compose files and project name throughout.

## Lightweight development

The bare `pnpm dev` gateway can run without a broker when `NATS_URLS` is unset. It holds room state and chat in memory. Start `pnpm dashboard` in a second terminal for Vite development.

To test JetStream with a single local broker, use the dedicated development Compose file and configure `NATS_REPLICAS=1` and `NATS_URLS=nats://127.0.0.1:4222`.

```sh
docker compose -f docker-compose.dev.yml up -d --wait
pnpm nats:setup
pnpm coordinator
```

Run `pnpm worker` and `pnpm dev` in separate terminals. For the four-broker benchmark environment, use `docker compose -f docker-compose.yml up -d --wait` and reset replicas to three.
