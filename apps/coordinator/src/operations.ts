import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { HashRing } from '@live-chat/consistent-hashing';
import type { Bus } from '@live-chat/nats-client';
import type { Control, ControlSettings, Plan } from '@live-chat/nats-client/control';
import { readOwner } from '@live-chat/nats-client/ownership';
import type { OutcomeTotals } from '@live-chat/nats-client/outcome-totals';
import { aggregateChannels, parseTargets, sampleBroker, sampleGateway, sampleWorker } from './observations.ts';
import type { PartitionRow, Target } from './observations.ts';

const intervalMs = 4000;
const maxCachedAgeMs = 20000;
type Policy = { action: string; phrases: string[] };

async function sampleInBatches<T, R>(items: T[], sample: (item: T) => Promise<R>): Promise<R[]> {
  const observations: R[] = [];
  for (let offset = 0; offset < items.length; offset += 8) {
    const batch = await Promise.allSettled(items.slice(offset, offset + 8).map(sample));
    for (const observation of batch) {
      if (observation.status === 'rejected') throw observation.reason;
      observations.push(observation.value);
    }
  }
  return observations;
}

async function sampleHttp<T>(targets: Target[], signal: AbortSignal, sample: (target: Target, signal: AbortSignal) => Promise<T>) {
  return sampleInBatches(targets, (target) => sample(target, signal));
}

async function consumerLag(bus: Bus) {
  const lag = new Map<number, number>();
  for await (const item of bus.manager.consumers.list(bus.ingress)) {
    const partition = /^partition-(\d+)$/.exec(item.name);
    if (partition) lag.set(Number(partition[1]), item.num_pending + item.num_ack_pending);
  }
  return lag;
}

function readOpsConfig(env: NodeJS.ProcessEnv) {
  const port = Number(env.OPS_PORT || '8082');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid OPS_PORT');
  return {
    port,
    host: env.OPS_HOST ?? '127.0.0.1',
    gateways: parseTargets(env.OPS_GATEWAYS ?? 'http://127.0.0.1:8080'),
    brokers: parseTargets(env.OPS_BROKERS),
    workers: parseTargets(env.OPS_WORKERS),
  };
}

export async function startOperations(
  bus: Bus, control: Control, settings: ControlSettings, moderation: Policy,
  onError: (error: unknown) => void, env: NodeJS.ProcessEnv = process.env,
  totals: (channelId: string) => OutcomeTotals | undefined = () => undefined,
) {
  const config = readOpsConfig(env);
  const abort = new AbortController();
  const recentOwners = new Map<string, string>();
  const changes: { time: number; version: number; moved: number }[] = [];
  let previousPlan: Plan | undefined;
  let ringWorkers: string | undefined;
  let ring: ReturnType<HashRing['samplePoints']> = [];

  async function samplePlacement() {
    const [plan, members] = await Promise.all([control.readPlan(), control.members(bus.partitions)]);
    const [lag, ingress, owners] = await Promise.all([
      consumerLag(bus).catch(() => new Map<number, number>()),
      bus.manager.streams.info(bus.ingress).then(({ state }) => state.messages).catch(() => null),
      sampleInBatches(Array.from({ length: bus.partitions }, (_, index) => index), (index) =>
        readOwner(bus, index).then((owner) => owner?.record.owner ?? null)),
    ]);
    return { plan, members, lag, ingress, owners };
  }

  async function sample() {
    const [gateways, brokers, workerMetrics, placement] = await Promise.all([
      sampleHttp(config.gateways, abort.signal, sampleGateway),
      sampleHttp(config.brokers, abort.signal, sampleBroker),
      sampleHttp(config.workers, abort.signal, sampleWorker),
      samplePlacement().then((data) => ({ data }), (error: unknown) => ({ error })),
    ]);
    if ('error' in placement) throw placement.error;
    const { plan, members, lag, ingress, owners } = placement.data;
    const sampledAt = Date.now();
    if (plan && previousPlan && plan.version > previousPlan.version) {
      const moved = previousPlan.assignments.filter((token, index) => token !== plan.assignments[index]).length;
      changes.push({ time: sampledAt, version: plan.version, moved });
      if (changes.length > 30) changes.shift();
    }
    if (plan && (previousPlan === undefined || plan.version >= previousPlan.version)) previousPlan = plan;
    const desiredOwners = plan?.assignments ?? [];

    for (const { token, id } of [ ...workerMetrics, ...members ]) {
      if (!token) continue;
      // Reinsert recently observed entries so an active worker's name stays in the cache.
      recentOwners.delete(token);
      recentOwners.set(token, id);
    }
    while (recentOwners.size > 256) recentOwners.delete(recentOwners.keys().next().value!);
    const ownerId = (token: string | null | undefined) => token ? recentOwners.get(token) ?? token : null;
    const partitions: PartitionRow[] = owners.map((owner, index) => ({
      id: index, worker: ownerId(owner), desired: ownerId(desiredOwners[index]), lag: lag.get(index) ?? null,
    }));

    const counts = (source: string[]) => {
      const result = new Map<string, number>();
      for (const id of source) result.set(id, (result.get(id) ?? 0) + 1);
      return result;
    };
    const owned = counts(owners.filter((token): token is string => token !== null));
    const desired = counts(desiredOwners.filter((token): token is string => token !== null));
    const byToken = new Map(workerMetrics.map((worker) => [worker.token, worker]));
    const assignedIds = [...new Set(members.map(({ id }) => id))].sort();
    if (assignedIds.join(',') !== ringWorkers) {
      ringWorkers = assignedIds.join(',');
      const hashRing = new HashRing(settings.virtualNodes);
      for (const id of assignedIds) hashRing.addNode(id);
      ring = hashRing.samplePoints(1024);
    }

    const workerRows = members.map(({ id, token }) => {
      const metrics = byToken.get(token);
      return {
        id, token, partitions: owned.get(token) ?? 0, desired: desired.get(token) ?? 0,
        up: true,
        metricsAvailable: metrics?.metricsAvailable ?? false,
        allowed: metrics?.allowed ?? 0,
        blocked: metrics?.blocked ?? 0,
        flagged: metrics?.flagged ?? 0,
        moderationCount: metrics?.moderationCount ?? 0,
        moderationSeconds: metrics?.moderationSeconds ?? 0,
      };
    });
    const memberIds = new Set(members.map(({ id }) => id));
    const workers = workerRows.concat(workerMetrics
      .filter(({ id }) => !memberIds.has(id))
      .map((worker) => ({ ...worker, token: worker.token ?? '', partitions: 0, desired: 0, up: false })));

    return {
      sampledAt,
      gateways: gateways.map(({ row }) => row),
      channels: aggregateChannels(gateways.flatMap(({ rooms }) => rooms === undefined ? [] : [rooms]), bus.partition, partitions)
        .map((room) => {
          const count = totals(room.id);
          return { ...room, accepted: count?.accepted ?? 0, rejected: count?.rejected ?? 0 };
        }),
      brokers,
      workers,
      partitions,
      ingressBacklog: ingress,
      ring,
      placementVersion: plan?.version ?? null,
      changes: changes.slice(),
      moderation,
    };
  }

  let snapshot: Awaited<ReturnType<typeof sample>> | undefined;
  const ready = () => snapshot?.placementVersion != null && Date.now() - snapshot.sampledAt < maxCachedAgeMs;
  const server = createServer({ requestTimeout: 5000 }, (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('content-type', 'application/json; charset=utf-8');
    if (request.method !== 'GET') {
      response.writeHead(405, { allow: 'GET' }).end('{"error":"Method not allowed"}');
      return;
    }
    switch (request.url) {
      case '/healthz':
        response.end('{"status":"ok"}');
        break;
      case '/readyz':
        if (ready()) response.end('{"status":"ready"}');
        else response.writeHead(503).end('{"status":"unavailable"}');
        break;
      case '/api/overview':
        if (snapshot) response.end(JSON.stringify(snapshot));
        else response.writeHead(503).end('{"error":"Waiting for first operations sample"}');
        break;
      case '/metrics': {
        const metrics = {
          chat_ops_ready: ready() ? 1 : 0,
          chat_ops_brokers_up: snapshot?.brokers.filter(({ up }) => up).length ?? 0,
          chat_ops_workers_up: snapshot?.workers.filter(({ up }) => up).length ?? 0,
          chat_ops_partitions_with_owner: snapshot?.partitions.filter(({ worker }) => worker !== null).length ?? 0,
          ...(snapshot?.ingressBacklog != null ? { chat_ops_ingress_unacked: snapshot.ingressBacklog } : {}),
        };
        response.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
        response.end(Object.entries(metrics).map(([metric, value]) => metric + ' ' + value).join('\n') + '\n');
        break;
      }
      default:
        response.writeHead(404).end('{"error":"Not found"}');
    }
  });
  server.listen({ host: config.host, port: config.port });
  await once(server, 'listening');

  const done = (async () => {
    while (!abort.signal.aborted) {
      try {
        snapshot = await sample();
      } catch (error) {
        if (!abort.signal.aborted) onError(error);
      }
      await delay(intervalMs, undefined, { signal: abort.signal }).catch(() => {});
    }
  })();
  return {
    address: server.address(),
    async stop() {
      abort.abort();
      await Promise.all([server[Symbol.asyncDispose](), done]);
    },
  };
}
