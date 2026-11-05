import { readConfig } from './config.ts';
import { connectBus, readBusConfig } from '@live-chat/nats-client';
import { natsBackend } from './nats-backend.ts';
import { createGateway } from './server.ts';

const config = readConfig();
const busConfig = process.env.NATS_URLS ? readBusConfig() : undefined;
const bus = busConfig ? await connectBus(busConfig) : undefined;
const backend = bus && busConfig ? natsBackend(bus, busConfig) : undefined;
let brokerReady = true;
const { app, disconnectViewers } = createGateway(config, { ready: () => brokerReady, ...(backend ? { backend } : {}) });
if (bus) {
  app.addHook('onClose', async () => { await bus.connection.close(); });
  void (async () => {
    for await (const status of bus.connection.status()) {
      if (status.type === 'disconnect') {
        brokerReady = false;
        disconnectViewers();
      }
      if (status.type === 'reconnect') brokerReady = true;
    }
  })().catch(() => {
    brokerReady = false;
    disconnectViewers();
  });
}
try {
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (error) {
  await app.close();
  throw error;
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().catch(() => { process.exitCode = 1; });
  });
}
