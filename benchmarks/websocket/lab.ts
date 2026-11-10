import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { connectBus, provision, readBusConfig } from '@live-chat/nats-client';
import { openChannelCatalog } from '@live-chat/nats-client/channel-catalog';
import { openControl, readControlSettings } from '@live-chat/nats-client/control';
import { readOwner } from '@live-chat/nats-client/ownership';
import { runLoad } from './load.ts';
import { parseWorkload } from './options.ts';

const [scenario = 'load', ...args] = process.argv.slice(2);
if (!['load', 'rebalance', 'failure', 'broker', 'gateway'].includes(scenario)) throw new Error('Unknown benchmark scenario');
const workload = parseWorkload(args);
const env = {
  ...process.env, JWT_SECRET: process.env.JWT_SECRET || randomUUID() + randomUUID(),
  NATS_NAMESPACE: 'bench_' + randomUUID().slice(0, 12), HOST: '127.0.0.1',
  CHANNEL_IDS: Array.from({ length: workload.channels }, (_, index) => 'load-' + index).join(','),
  AUTH_TIMEOUT_MS: '10000', MAX_CONNECTIONS_PER_IP: String(workload.clients), METRICS_ENABLED: 'true',
};
const composeProject = process.env.BENCHMARK_COMPOSE_PROJECT;
const basePort = Number(process.env.BENCHMARK_GATEWAY_BASE_PORT ?? 0);
if (!Number.isInteger(basePort) || basePort < 0 || basePort > 65533) throw new Error('Invalid BENCHMARK_GATEWAY_BASE_PORT');
if (scenario === 'broker' && !composeProject) throw new Error('Set BENCHMARK_COMPOSE_PROJECT to your local Compose project');
const config = readBusConfig(env);
const settings = readControlSettings(env);
const children: ChildProcessWithoutNullStreams[] = [];
const resourceSamples: Array<{ elapsedMs: number; gateways: Record<string, number>[] }> = [];
const changes: Array<Record<string, string | number | boolean>> = [];
const bus = await connectBus(config);
const control = await openControl(bus, config.NATS_REPLICAS, settings);
const catalog = await openChannelCatalog(bus, config.NATS_REPLICAS);
let brokerAdded = false;
let brokerStopped: string | undefined;

function start(path: string, overrides: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [path], { env: { ...env, ...overrides } });
  child.stdout.resume();
  child.stderr.on('data', (data: Buffer) => process.stderr.write(data));
  children.push(child);
  return child;
}

function awaitOutput(child: ChildProcessWithoutNullStreams, pattern: RegExp) {
  return new Promise<RegExpMatchArray>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => finish(undefined, new Error('Timed out starting benchmark process')), 12000);
    function data(chunk: Buffer) {
      output = (output + chunk.toString()).slice(-8192);
      const match = output.match(pattern);
      if (match) finish(match);
    }
    function earlyExit() { finish(undefined, new Error('Benchmark process exited before startup')); }
    function finish(match?: RegExpMatchArray, error?: Error) {
      clearTimeout(timer);
      child.stdout.off('data', data);
      child.off('exit', earlyExit);
      if (error) reject(error);
      else resolve(match!);
    }
    child.stdout.on('data', data);
    child.once('exit', earlyExit);
  });
}

async function waitForPlacement(memberCount: number) {
  const deadline = performance.now() + 30000;
  while (performance.now() < deadline) {
    const plan = await control.readPlan();
    if (plan?.members.length === memberCount && plan.assignments.every(Boolean)) {
      const owners = await Promise.all(plan.assignments.map((_, index) => readOwner(bus, index)));
      if (plan.assignments.every((assignment, index) => owners[index]?.record.owner === assignment)) return plan;
    }
    await delay(150);
  }
  throw new Error('Partition ownership did not converge for ' + memberCount + ' workers');
}

async function docker(...args: string[]) {
  if (!composeProject) throw new Error('A local Compose project is required for broker changes');
  return (await promisify(execFile)('docker', ['compose', '-p', composeProject, ...args], { timeout: 40000 })).stdout;
}

function monitorGateway(urls: string[]) {
  const started = performance.now();
  let sampling = false;
  const timer = setInterval(async () => {
    if (sampling) return;
    sampling = true;
    try {
      const gateways = await Promise.all(urls.map(async (gateway) => {
        const { origin } = new URL(gateway.replace('ws:', 'http:'));
        const response = await fetch(origin + '/metrics', { signal: AbortSignal.timeout(1000) });
        return Object.fromEntries((await response.text()).split('\n').filter((line) => line && !line.startsWith('#'))
          .map((line) => {
            const [name, value] = line.split(' ');
            return [name, Number(value)];
          }));
      }));
      resourceSamples.push({ elapsedMs: performance.now() - started, gateways });
    } catch {
      // A missed scrape leaves a gap in the time series.
    } finally {
      sampling = false;
    }
  }, 1000);
  return () => clearInterval(timer);
}

async function stop(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
  child.kill(signal);
  await exit;
}

async function startGateway(port: number) {
  const process = start('apps/gateway/src/main.ts', { PORT: String(port) });
  const match = await awaitOutput(process, /Server listening at http:\/\/127\.0\.0\.1:(\d+)/);
  return { process, port: Number(match[1]) };
}

let stopMonitor = () => {};
try {
  await provision(bus, config);
  const coordinator = start('apps/coordinator/src/main.ts', { OPS_PORT: '0' });
  await awaitOutput(coordinator, /Worker coordinator started/);
  const workers = ['worker-1', 'worker-2', 'worker-3', 'worker-4'].map((WORKER_ID) =>
    start('apps/chat-worker/src/main.ts', { WORKER_ID, WORKER_METRICS_PORT: '0' }));
  const initial = await waitForPlacement(4);
  const gateways = await Promise.all(Array.from({ length: 3 }, (_, index) => startGateway(basePort ? basePort + index : 0)));
  const urls = gateways.map(({ port }) => 'ws://127.0.0.1:' + port + '/ws');
  stopMonitor = monitorGateway(urls);

  process.env.JWT_SECRET = env.JWT_SECRET;
  const result = await runLoad({ ...workload, urls }, {
    async onTraffic() {
      if (scenario === 'load') return;
      await delay(Math.min(2000, Math.max(100, workload.duration * 200)));
      const started = performance.now();
      if (scenario === 'rebalance') {
        if (composeProject) {
          const running = await docker('--profile', 'scale', 'ps', '--services', '--status', 'running');
          if (running.split(/\s+/).includes('nats-5')) throw new Error('Stop nats-5 before measuring a four-to-five broker change');
          brokerAdded = true;
          await docker('--profile', 'scale', 'up', '-d', '--wait', '--wait-timeout', '30', 'nats-5');
        }
        const fifth = start('apps/chat-worker/src/main.ts', { WORKER_ID: 'worker-5', WORKER_METRICS_PORT: '0' });
        const registration = await awaitOutput(fifth, /worker-5 registered as ([a-f0-9-]+)/);
        const scaled = await waitForPlacement(5);
        const moved = scaled.assignments.filter((owner, index) => owner !== initial.assignments[index]).length;
        if (moved === 0 || !scaled.assignments.includes(registration[1]!)) throw new Error('The fifth worker did not acquire a partition');
        changes.push({ event: 'scale-out', durationMs: performance.now() - started, movedPartitions: moved, addedBroker: brokerAdded });
      } else if (scenario === 'failure') {
        await stop(workers[0]!, 'SIGKILL');
        const recovered = await waitForPlacement(3);
        const moved = recovered.assignments.filter((owner, index) => owner !== initial.assignments[index]).length;
        changes.push({ event: 'worker-killed', ownershipRecoveryMs: performance.now() - started, movedPartitions: moved });
      } else if (scenario === 'gateway') {
        const gateway = gateways[0]!;
        await stop(gateway.process, 'SIGKILL');
        const downtimeMs = 2000;
        await delay(downtimeMs);
        await startGateway(gateway.port);
        changes.push({ event: 'gateway-restarted', downtimeMs, listeningAgainMs: performance.now() - started });
      } else {
        const info = await bus.manager.streams.info(bus.outcomes);
        const leader = info.cluster?.leader;
        if (!leader || !/^nats-[1-4]$/.test(leader)) throw new Error('Expected one of the four local brokers to lead outcomes');
        brokerStopped = leader;
        await docker('kill', '--signal', 'SIGKILL', leader);
        const deadline = performance.now() + 15000;
        for (;;) {
          const cluster = await bus.manager.streams.info(bus.outcomes).then((result) => result.cluster).catch(() => undefined);
          if (cluster?.leader && cluster.leader !== leader) {
            changes.push({ event: 'broker-killed', oldLeader: leader, newLeader: cluster.leader, leaderRecoveryMs: performance.now() - started });
            break;
          }
          if (performance.now() >= deadline) throw new Error('The outcome stream did not elect a new leader');
          await delay(150);
        }
      }
    },
  });
  const deployment = {
    gateways: urls.length, initialWorkers: workers.length, logicalPartitions: config.CHAT_PARTITIONS,
    replicas: config.NATS_REPLICAS, ackWaitMs: config.CHAT_ACK_WAIT_MS, workerLeaseMs: settings.leaseMs,
  };
  const report = { ...result, scenario, deployment, changes, gatewaySamples: resourceSamples };
  mkdirSync(dirname(workload.output), { recursive: true });
  writeFileSync(workload.output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ connections: result.connections, delivery: result.delivery, changes }, null, 2));
  const { connections, delivery } = result;
  const gatewayRecoveryFailed = scenario === 'gateway' &&
    (connections.reconnected === 0 || connections.readyAtEnd !== connections.joined || connections.recoveryFailures > 0);
  if (connections.joined !== workload.clients || delivery.missing || delivery.unconfirmed || gatewayRecoveryFailed) {
    process.exitCode = 1;
  }
} finally {
  stopMonitor();
  await Promise.allSettled(children.map((child) => stop(child, 'SIGTERM')));
  if (brokerStopped) await docker('start', brokerStopped);
  if (brokerAdded) await docker('--profile', 'scale', 'stop', 'nats-5');
  for (const stream of [bus.ingress, bus.outcomes, bus.deadLetters, catalog.stream, 'KV_' + bus.prefix + '_totals', ...control.streams]) {
    await bus.manager.streams.delete(stream).catch(() => false);
  }
  await bus.connection.close();
}
