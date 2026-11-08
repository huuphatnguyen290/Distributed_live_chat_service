import { useEffect, useState } from 'react';

export type GatewaySample = {
  id: string; up: boolean; connections: number; ingress: number; persisted: number; deliveries: number;
  slow: number; bufferedBytes: number; cpuSeconds: number; rssBytes: number; p99Ms: number | null;
};
export type Channel = {
  id: string; name: string; viewers: number; partition?: number | null; worker?: string | null;
  accepted?: number; rejected?: number;
};
export type WorkerSample = {
  id: string; token: string; partitions: number; desired: number; up: boolean; metricsAvailable?: boolean;
  allowed: number; blocked: number; flagged: number; moderationCount: number; moderationSeconds: number;
};
export type Overview = {
  sampledAt: number;
  gateways: GatewaySample[];
  channels: Channel[];
  brokers: { id: string; up: boolean; peers: string[]; leader: string | null }[];
  workers: WorkerSample[];
  partitions: { id: number; worker: string | null; desired: string | null; lag: number | null }[];
  ring: { worker: string; position: number }[];
  placementVersion: number | null;
  changes: { time: number; version: number; moved: number }[];
  moderation: { action: string; phrases: string[] };
};
export type Telemetry = { latest: Overview | undefined; readings: Overview[]; reachable: boolean };

const FIELDS = ['gateways', 'channels', 'brokers', 'workers', 'partitions', 'ring', 'changes'] as const;
function isOverview(value: unknown): value is Overview {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<Overview>;
  return typeof candidate.sampledAt === 'number' && Number.isFinite(candidate.sampledAt) &&
    FIELDS.every((field) => Array.isArray(candidate[field])) &&
    typeof candidate.moderation?.action === 'string' && Array.isArray(candidate.moderation.phrases);
}

export function useTelemetry(): Telemetry {
  const [readings, setReadings] = useState<Overview[]>([]);
  const [reachable, setReachable] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const response = await fetch('/api/overview', { cache: 'no-store', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(4000)]) });
        const sample: unknown = response.ok ? await response.json() : null;
        if (!isOverview(sample)) throw new Error('No current overview');
        if (stop.signal.aborted) return;
        setReachable(true);
        setReadings((history) => {
          const previous = history.at(-1);
          return previous?.sampledAt === sample.sampledAt ? history : [...history, sample].slice(-90);
        });
      } catch {
        if (!stop.signal.aborted) setReachable(false);
      } finally {
        if (!stop.signal.aborted) timer = setTimeout(poll, 2500);
      }
    }
    void poll();
    return () => { stop.abort(); clearTimeout(timer); };
  }, []);
  return { latest: readings.at(-1), readings, reachable };
}

export function counterRate(before: number | null, after: number | null, milliseconds: number) {
  return before === null || after === null || !Number.isFinite(before) || !Number.isFinite(after) ||
    after < before || milliseconds <= 0 ? null : (after - before) * 1000 / milliseconds;
}

export function sumReported(values: (number | null | undefined)[]) {
  const valid = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return valid.length ? valid.reduce((total, value) => total + value, 0) : null;
}

export function deliveryRate(before: Overview | undefined, latest: Overview | undefined,
  metric: 'ingress' | 'deliveries' | 'cpuSeconds') {
  if (!before || !latest) return null;
  return sumReported(latest.gateways.filter(({ up }) => up).map((gateway) =>
    counterRate(before.gateways.find(({ id, up }) => id === gateway.id && up)?.[metric] ?? null,
      gateway[metric], latest.sampledAt - before.sampledAt)));
}

export function moderationRate(before: Overview | undefined, latest: Overview | undefined,
  metric: 'moderationCount' | 'moderationSeconds') {
  if (!before || !latest) return null;
  const visible = (worker: WorkerSample) => worker.up && worker.metricsAvailable !== false;
  return sumReported(latest.workers.filter(visible).map((worker) =>
    counterRate(before.workers.find((previous) => previous.token === worker.token && visible(previous))?.[metric] ?? null,
      worker[metric], latest.sampledAt - before.sampledAt)));
}
