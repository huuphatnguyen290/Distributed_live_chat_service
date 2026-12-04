import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { expect, it } from 'vitest';
import { connectBus, encode, provision, readBusConfig } from '@live-chat/nats-client';
import { openControl, startCoordinator } from '@live-chat/nats-client/control';
import { startManagedWorker } from '../../chat-worker/src/managed.ts';
import { createWorkerMetrics, startWorkerMetricsServer } from '../../chat-worker/src/metrics.ts';
import { startOperations } from './operations.ts';

it.runIf(process.env.RUN_NATS_TESTS === '1')('exposes actual worker placement, backlog, and moderation counts', async () => {
  const config = readBusConfig({
    ...process.env, CHAT_PARTITIONS: '1', NATS_NAMESPACE: 'ops_' + randomUUID().slice(0, 8),
  });
  const bus = await connectBus(config);
  const settings = { leaseMs: 3000, heartbeatMs: 500, reconcileMs: 100, virtualNodes: 4 };
  try {
    await provision(bus, config);
    const control = await openControl(bus, config.NATS_REPLICAS, settings);
    const coordinator = startCoordinator(control, 1, settings);
    try {
      const metrics = createWorkerMetrics();
      const worker = await startManagedWorker(bus, control, 'worker-ops', [], 'block', settings, metrics);
      try {
        const endpoint = await startWorkerMetricsServer('127.0.0.1', 0, { id: 'worker-ops', token: worker.token }, metrics, worker.ready);
        try {
          const address = endpoint.address() as AddressInfo;
          const operations = await startOperations(bus, control, settings, { action: 'block', phrases: [] }, () => {}, {
            OPS_PORT: '0',
            OPS_GATEWAYS: '',
            OPS_WORKERS: 'http://127.0.0.1:' + address.port,
          });
          try {
            const origin = 'http://127.0.0.1:' + (operations.address as AddressInfo).port;
            const messageId = randomUUID();
            await bus.js.publish(bus.ingressSubject(0), encode({
              messageId, requestId: 'ops-1', userId: 'ops-test', username: 'Ops Test',
              channelId: 'general', content: 'Observed by the metrics test', timestamp: Date.now(),
            }));
            await expect.poll(async () => {
              const response = await fetch(origin + '/api/overview');
              return response.json();
            }, { timeout: 10000, interval: 150 }).toMatchObject({
              workers: [{ id: 'worker-ops', token: worker.token, up: true, allowed: 1, moderationCount: 1 }],
              partitions: [{ id: 0, worker: 'worker-ops', desired: 'worker-ops', lag: 0 }],
              ingressBacklog: 0,
            });
            expect((await fetch(origin + '/readyz')).status).toBe(200);
            expect(await (await fetch(origin + '/metrics')).text()).toContain('chat_ops_workers_up 1');
          } finally {
            await operations.stop();
          }
        } finally {
          await endpoint[Symbol.asyncDispose]();
        }
      } finally {
        await worker.stop();
      }
    } finally {
      await coordinator.stop();
      for (const stream of [...control.streams, bus.ingress, bus.outcomes, bus.deadLetters]) {
        await bus.manager.streams.delete(stream).catch(() => false);
      }
    }
  } finally {
    await bus.connection.close();
  }
}, 18000);
