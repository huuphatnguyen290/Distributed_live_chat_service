export type Target = { id: string; origin: string };
export type Room = { id: string; name: string; viewers: number; createdAt?: number };
export type PartitionRow = { id: number; worker: string | null; desired: string | null; lag: number | null };

export function parseTargets(value: string | undefined): Target[] {
  const targets = (value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const item = /^(?<id>[\w.:-]+)=(?<origin>.+)$/.exec(entry);
    const url = new URL(item?.groups?.origin ?? entry);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error('Monitoring targets must be HTTP origins');
    }
    return { id: item?.groups?.id, url };
  });
  if (targets.length > 32) throw new Error('Too many monitoring targets');
  const ids = new Set<string>();
  return targets.map(({ id, url }) => {
    const unique = id ?? (targets.filter((target) => target.url.hostname === url.hostname).length > 1 ? url.host : url.hostname);
    if (ids.has(unique)) throw new Error('Monitoring target names must be unique');
    ids.add(unique);
    return { id: unique, origin: url.origin };
  });
}

export function parseMetrics(input: string): Map<string, number> {
  const result = new Map<string, number>();
  for (const line of input.split('\n')) {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)\s+([^\s]+)/.exec(line);
    if (!match) continue;
    const sample = Number(match[2]);
    if (Number.isFinite(sample)) result.set(match[1]!, sample);
  }
  return result;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseRooms(value: unknown): Room[] | undefined {
  if (!Array.isArray(value)) return;
  const rooms: Room[] = [];
  for (const entry of value) {
    const item = record(entry);
    if (!item || typeof item.id !== 'string' || typeof item.name !== 'string' ||
        typeof item.viewers !== 'number' || !Number.isSafeInteger(item.viewers) || item.viewers < 0) return;
    rooms.push({
      id: item.id, name: item.name, viewers: item.viewers,
      ...(typeof item.createdAt === 'number' && Number.isSafeInteger(item.createdAt) ? { createdAt: item.createdAt } : {}),
    });
  }
  return rooms;
}

export function aggregateChannels(roomSnapshots: Room[][], partition: (id: string) => number, partitions: PartitionRow[]) {
  const rooms = new Map<string, Room>();
  for (const gateway of roomSnapshots) {
    for (const room of gateway) {
      const current = rooms.get(room.id);
      if (current) current.viewers += room.viewers;
      else rooms.set(room.id, { ...room });
    }
  }
  const owners = new Map(partitions.map(({ id, worker }) => [id, worker]));
  return [...rooms.values()].sort((first, second) => first.id.localeCompare(second.id)).map((room) => {
    const id = partition(room.id);
    return { ...room, partition: id, worker: owners.get(id) ?? null };
  });
}

async function request(target: Target, path: string, signal: AbortSignal): Promise<Response | undefined> {
  try {
    const response = await fetch(target.origin + path, {
      signal: AbortSignal.any([AbortSignal.timeout(1500), signal]),
      redirect: 'error',
    });
    if (response.ok) return response;
    await response.body?.cancel();
  } catch {
    // A missing sample is reported by the service's availability flag.
  }
}

async function sampleJson(target: Target, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await request(target, path, signal);
  return response?.json().catch(() => undefined);
}

async function sampleMetrics(target: Target, signal: AbortSignal) {
  const response = await request(target, '/metrics', signal);
  const body = await response?.text().catch(() => undefined);
  return body === undefined ? undefined : parseMetrics(body);
}

export async function sampleGateway(target: Target, signal: AbortSignal) {
  const [metrics, rooms] = await Promise.all([
    sampleMetrics(target, signal),
    sampleJson(target, '/channels', signal).then(parseRooms),
  ]);
  return {
    rooms,
    row: {
      id: target.id,
      up: rooms !== undefined || metrics !== undefined,
      metricsAvailable: metrics?.has('chat_websocket_connections') ?? false,
      roomsAvailable: rooms !== undefined,
      connections: metrics?.get('chat_websocket_connections') ?? 0,
      ingress: metrics?.get('chat_gateway_ingress_total') ?? 0,
      persisted: metrics?.get('chat_gateway_persisted_total') ?? 0,
      deliveries: metrics?.get('chat_gateway_deliveries_total') ?? 0,
      slow: metrics?.get('chat_websocket_slow_disconnects_total') ?? 0,
      bufferedBytes: metrics?.get('chat_websocket_buffered_bytes') ?? 0,
      cpuSeconds: metrics?.get('process_cpu_seconds_total') ?? 0,
      rssBytes: metrics?.get('process_resident_memory_bytes') ?? 0,
      p99Ms: metrics?.get('chat_gateway_delivery_p99_ms') ?? null,
    },
  };
}

export async function sampleBroker(target: Target, signal: AbortSignal) {
  const [stats, routes, jsz] = (await Promise.all([
    sampleJson(target, '/varz', signal), sampleJson(target, '/routez', signal), sampleJson(target, '/jsz', signal),
  ])).map(record);
  const peers = new Set<string>();
  if (Array.isArray(routes?.routes)) {
    for (const route of routes.routes) {
      const details = record(route);
      if (typeof details?.remote_name === 'string' && details.remote_name) peers.add(details.remote_name);
    }
  }
  const leader = record(jsz?.meta_cluster)?.leader;
  return {
    id: typeof stats?.server_name === 'string' ? stats.server_name : target.id,
    up: stats !== undefined,
    peers: [...peers].sort(),
    leader: typeof leader === 'string' && leader ? leader : null,
  };
}

export async function sampleWorker(target: Target, signal: AbortSignal) {
  const [metrics, value] = await Promise.all([sampleMetrics(target, signal), sampleJson(target, '/identity', signal)]);
  const identity = record(value);
  return {
    id: typeof identity?.id === 'string' ? identity.id : target.id,
    token: typeof identity?.token === 'string' ? identity.token : undefined,
    metricsAvailable: metrics?.has('chat_worker_moderation_duration_seconds_count') ?? false,
    allowed: metrics?.get('chat_worker_moderation_allowed_total') ?? 0,
    blocked: metrics?.get('chat_worker_moderation_blocked_total') ?? 0,
    flagged: metrics?.get('chat_worker_moderation_flagged_total') ?? 0,
    moderationCount: metrics?.get('chat_worker_moderation_duration_seconds_count') ?? 0,
    moderationSeconds: metrics?.get('chat_worker_moderation_duration_seconds_sum') ?? 0,
  };
}
