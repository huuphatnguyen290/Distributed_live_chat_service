import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseWorkload } from './options.ts';
import { runLoad } from './load.ts';

const workload = parseWorkload(process.argv.slice(2));
const result = await runLoad(workload);
mkdirSync(dirname(workload.output), { recursive: true });
writeFileSync(workload.output, JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify({ connections: result.connections, delivery: result.delivery, generator: result.generator }, null, 2));
if (result.connections.joined !== workload.clients || result.delivery.missing > 0 || result.delivery.unconfirmed > 0) {
  process.exitCode = 1;
}
