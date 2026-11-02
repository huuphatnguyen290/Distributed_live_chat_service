import { randomBytes } from 'node:crypto';
import { cpus, platform, release, totalmem } from 'node:os';
import { createHistogram } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServerMessage } from '@live-chat/protocol';
import { Viewer } from './client.ts';
import type { Workload } from './options.ts';
import { DeliveryTracker, recordMs, summarizeLatency } from './tracker.ts';

type Hooks = {
  onTraffic?: (viewers: readonly Viewer[]) => Promise<void>;
};

function selectPublishers(viewers: Viewer[], count: number, seed: number) {
  // Shuffle only the prefix needed for the sample.
  const available = [...viewers];
  for (let index = 0; index < count; index++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    const other = index + seed % (available.length - index);
    [available[index], available[other]] = [available[other]!, available[index]!];
  }
  return available.slice(0, count);
}

export async function runLoad(workload: Workload, hooks: Hooks = {}) {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error('Set JWT_SECRET to match the benchmark gateways');
  const auth = {
    key: new TextEncoder().encode(secret), issuer: process.env.JWT_ISSUER ?? 'live-chat',
    audience: process.env.JWT_AUDIENCE ?? 'live-chat-websocket',
  };
  const prefix = 'load-' + randomBytes(6).toString('hex') + '-';
  const ledger = new DeliveryTracker();
  const connectedLatency = createHistogram();
  const initialErrors = new Map<string, number>();
  const channels = new Map<string, number>();
  const reconnecting = new Set<Promise<void>>();
  const abort = new AbortController();
  let active = true;
  let disconnects = 0;
  let reconnected = 0;
  let recoveryFailures = 0;
  let errors = 0;
  let skipped = 0;
  let peakRss = 0;
  let totalObservedFrames = 0;
  const cpuStart = process.cpuUsage();
  const runStarted = performance.now();
  const sample = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage.rss()); }, 100);
  sample.unref();

  function onFrame(viewer: Viewer, message: ServerMessage) {
    switch (message.type) {
      case 'CHAT_MESSAGE':
        totalObservedFrames++;
        ledger.delivery(message.content, message.messageId, message.sequence, viewer, performance.now());
        break;
      case 'MESSAGE_ACK':
        if (message.requestId.startsWith(prefix)) ledger.ack(message.requestId, message.messageId);
        break;
      case 'MESSAGE_REJECTED':
        if (message.requestId.startsWith(prefix)) ledger.reject(message.requestId);
        break;
      case 'ERROR':
        if (message.requestId?.startsWith(prefix)) errors++;
        break;
    }
  }

  async function recover(viewer: Viewer) {
    for (let attempt = 0; active && attempt < 8; attempt++) {
      await delay(Math.min(2000, 100 * 2 ** attempt), undefined, { signal: abort.signal }).catch(() => {});
      if (!active) return;
      try {
        await viewer.connect(true);
        reconnected++;
        return;
      } catch {
        // Resume retries use the last sequence successfully received by this viewer.
      }
    }
    if (active) recoveryFailures++;
  }

  function onDisconnect(viewer: Viewer) {
    if (!active) return;
    disconnects++;
    if (viewer.slot < 0) return;
    const pending = recover(viewer);
    reconnecting.add(pending);
    void pending.finally(() => reconnecting.delete(pending));
  }

  const viewers = Array.from({ length: workload.clients }, (_, index) => {
    const id = workload['client-offset'] + index;
    const channel = 'load-' + id % workload.channels;
    const url = workload.urls[index % workload.urls.length]!;
    return new Viewer(prefix + id, channel, url, auth, onFrame, onDisconnect);
  });
  try {
    const rampMs = workload['ramp-up'] * 1000;
    const batch = rampMs > 0 ? Math.max(1, Math.min(256, Math.ceil(viewers.length / rampMs * 200))) : 256;
    for (let index = 0; index < viewers.length; index += batch) {
      const scheduled = runStarted + rampMs * index / viewers.length;
      if (scheduled > performance.now()) await delay(scheduled - performance.now());
      await Promise.all(viewers.slice(index, index + batch).map(async (viewer) => {
        const start = performance.now();
        try {
          await viewer.connect(false);
          recordMs(connectedLatency, performance.now() - start);
        } catch (error) {
          const code = error instanceof Error ? error.message : 'Unknown connection failure';
          initialErrors.set(code, (initialErrors.get(code) ?? 0) + 1);
        }
      }));
    }
    const connected = viewers.filter((viewer) => viewer.ready);
    const timeToConnectMs = performance.now() - runStarted;
    for (const viewer of connected) {
      viewer.slot = channels.get(viewer.channel) ?? 0;
      channels.set(viewer.channel, viewer.slot + 1);
    }
    const publishers = selectPublishers(connected, Math.min(workload.publishers, connected.length), workload.seed);
    const started = performance.now();
    const hook = hooks.onTraffic?.(connected);
    const hookResult = hook?.then(() => undefined, (error: unknown) => error);
    const requested = workload.duration * workload['messages-per-second'];
    const interval = 1000 / workload['messages-per-second'];
    let scheduled = 0;
    while (performance.now() - started < workload.duration * 1000) {
      const due = Math.min(requested, Math.floor((performance.now() - started) / interval) + 1);
      while (scheduled < due) {
        const viewer = publishers[scheduled % publishers.length];
        const requestId = prefix + scheduled++;
        if (viewer?.send(requestId, requestId)) {
          ledger.sent(requestId, viewer.channel, channels.get(viewer.channel)!, performance.now());
        } else skipped++;
      }
      const next = started + scheduled * interval - performance.now();
      await delay(Math.max(1, Math.min(25, Number.isFinite(next) ? next : 25)));
    }
    const trafficSeconds = (performance.now() - started) / 1000;
    const error = await hookResult;
    if (error) throw error;
    const until = performance.now() + workload['settle-seconds'] * 1000;
    for (;;) {
      const status = ledger.summary();
      if ((status.missing === 0 && status.unconfirmed === 0) || performance.now() >= until) break;
      await delay(50);
    }
    const delivery = ledger.summary();
    const cpu = process.cpuUsage(cpuStart);
    return {
      recordedAt: new Date().toISOString(),
      environment: { node: process.versions.node, platform: platform(), release: release(), cpu: cpus()[0]?.model,
        logicalCpus: cpus().length, memoryBytes: totalmem() },
      workload, trafficSeconds, requested, rateUnscheduled: requested - scheduled, skipped, errors,
      connections: {
        requested: workload.clients, joined: connected.length, readyAtEnd: connected.filter((viewer) => viewer.ready).length,
        timeToConnectMs, connectLatencyMs: summarizeLatency(connectedLatency),
        initialErrors: Object.fromEntries(initialErrors), disconnects, reconnected, recoveryFailures,
      },
      delivery: { ...delivery, totalObservedFrames, inputPerSecond: delivery.sent / trafficSeconds,
        acceptedObservedPerSecond: delivery.acceptedObserved / trafficSeconds,
        uniqueViewerDeliveriesPerSecond: delivery.uniqueDeliveries / trafficSeconds },
      generator: { peakRssBytes: Math.max(peakRss, process.memoryUsage.rss()), userCpuUs: cpu.user, systemCpuUs: cpu.system },
    };
  } finally {
    active = false;
    abort.abort();
    clearInterval(sample);
    for (const viewer of viewers) viewer.close();
    await Promise.allSettled(reconnecting);
  }
}
