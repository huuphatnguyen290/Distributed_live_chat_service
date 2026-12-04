import { readConfig } from './config.ts';
import { createGateway } from './server.ts';

const config = readConfig();
const { app } = createGateway(config);
await app.listen({ host: config.HOST, port: config.PORT });
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void app.close().catch(() => { process.exitCode = 1; });
  });
}
