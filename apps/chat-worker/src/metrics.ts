import { once } from 'node:events';
import { createServer } from 'node:http';

const durationBounds = [0.00001, 0.00005, 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1];

export function createWorkerMetrics() {
  const decisions = { accepted: 0, blocked: 0, flagged: 0 };
  const durations = new Array<number>(durationBounds.length + 1).fill(0);
  let durationSum = 0;
  let durationCount = 0;
  let ackFailures = 0;
  let retries = 0;

  return {
    recordModeration(status: keyof typeof decisions, seconds: number) {
      decisions[status]++;
      durationCount++;
      durationSum += seconds;
      const index = durationBounds.findIndex((bound) => seconds <= bound);
      durations[index < 0 ? durationBounds.length : index]!++;
    },
    recordAckFailure() { ackFailures++; },
    recordRetry() { retries++; },
    exposition() {
      const counters = {
        chat_worker_moderation_allowed_total: decisions.accepted,
        chat_worker_moderation_blocked_total: decisions.blocked,
        chat_worker_moderation_flagged_total: decisions.flagged,
        chat_worker_ack_failures_total: ackFailures,
        chat_worker_retries_total: retries,
      };
      const latency = 'chat_worker_moderation_duration_seconds';
      const lines = Object.entries(counters).flatMap(([name, value]) => [
        '# TYPE ' + name + ' counter', name + ' ' + value,
      ]);
      lines.push('# TYPE ' + latency + ' histogram');
      let cumulative = 0;
      for (const [index, hits] of durations.entries()) {
        cumulative += hits;
        lines.push(latency + '_bucket{le="' + (durationBounds[index] ?? '+Inf') + '"} ' + cumulative);
      }
      lines.push(latency + '_count ' + durationCount, latency + '_sum ' + durationSum);
      return lines.join('\n') + '\n';
    },
  };
}

export type WorkerMetrics = ReturnType<typeof createWorkerMetrics>;

export async function startWorkerMetricsServer(
  host: string, port: number, identity: { id: string; token: string }, metrics: WorkerMetrics, ready: () => boolean,
) {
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
      case '/identity':
        response.end(JSON.stringify(identity));
        break;
      case '/metrics':
        response.setHeader('content-type', 'text/plain; version=0.0.4; charset=utf-8');
        response.end(metrics.exposition());
        break;
      default:
        response.writeHead(404).end('{"error":"Not found"}');
    }
  });
  server.listen({ host, port });
  await once(server, 'listening');
  return server;
}
