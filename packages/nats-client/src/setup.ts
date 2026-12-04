import { connectBus, provision, readBusConfig } from './index.ts';

const config = readBusConfig();
const bus = await connectBus(config);
try {
  await provision(bus, config);
  console.log('Provisioned ingress, outcomes, and dead-letter streams.');
} finally {
  await bus.connection.close();
}
