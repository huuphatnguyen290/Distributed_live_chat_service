import { spawnSync } from 'node:child_process';

const workspace = ['--env-file-if-exists=.env'];
const fault = ['--clients', '500', '--channels', '25', '--publishers', '50', '--messages-per-second', '60',
  '--duration', '20', '--ramp-up', '2', '--settle-seconds', '20'];
const results = 'benchmarks/results/';
const scenarios = [
  ['--expose-gc', 'benchmarks/moderation/run.ts'],
  ['benchmarks/rebalancing/ring.ts'],
  [...workspace, 'benchmarks/websocket/lab.ts', 'rebalance', ...fault, '--output', results + 'rebalance-latest.json'],
  [...workspace, 'benchmarks/websocket/lab.ts', 'failure', ...fault, '--output', results + 'worker-failure-latest.json'],
  [...workspace, 'benchmarks/websocket/lab.ts', 'gateway', ...fault, '--output', results + 'gateway-restart-latest.json'],
  ...(process.env.BENCHMARK_COMPOSE_PROJECT
    ? [[...workspace, 'benchmarks/websocket/lab.ts', 'broker', ...fault, '--output', results + 'broker-failure-latest.json']]
    : []),
  [...workspace, 'benchmarks/websocket/lab.ts', 'load', '--duration', '20', '--ramp-up', '22', '--settle-seconds', '15',
    '--output', results + 'websocket-latest.json'],
];
for (const args of scenarios) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exitCode = 1;
}
