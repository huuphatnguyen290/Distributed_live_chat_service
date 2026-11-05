import { setTimeout as delay } from 'node:timers/promises';
import { connectBus, readBusConfig } from './index.ts';

const config = readBusConfig();
const deadline = performance.now() + 40000;
for (;;) {
  const clients = await Promise.allSettled(config.NATS_URLS.map(async (url) => {
    const bus = await connectBus({ ...config, NATS_URLS: [url] });
    await bus.connection.close();
  }));
  if (clients.every((result) => result.status === 'fulfilled')) {
    console.log('All configured NATS endpoints can handle JetStream requests.');
    break;
  }
  if (performance.now() >= deadline) {
    const unavailable = clients.filter((result) => result.status === 'rejected').length;
    throw new Error('JetStream readiness timed out for ' + unavailable + ' NATS endpoint(s)');
  }
  await delay(500);
}
