# Distributed Live Chat Service

A TypeScript backend for livestream chat. It uses WebSockets for viewer connections and a channel membership index so each broadcast visits only the viewers in that channel.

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

Run `pnpm check` for lint, strict type checking, and automated tests. See the [wire protocol](docs/MESSAGE_PROTOCOL.md) and [implementation tracker](IMPLEMENTATION_PLAN.md).

## Run the four-broker cluster

Set `NATS_PASSWORD` and `NATS_ROUTE_PASSWORD` in `.env` to separate random hex strings. Run `docker compose up -d --wait` to start the brokers. Each broker has persistent JetStream storage, authenticated client and route ports, and a loopback-only monitoring endpoint. The client ports on the host are 4222 through 4225. Monitoring is available at `/healthz`, `/routez`, and `/jsz` on ports 18222 through 18225.
