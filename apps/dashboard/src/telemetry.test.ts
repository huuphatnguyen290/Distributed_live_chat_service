import { describe, expect, it } from 'vitest';
import { counterRate, deliveryRate, sumReported, type GatewaySample, type Overview } from './telemetry.ts';

const gateway = {
  id: 'gateway-1', up: true, connections: 3, ingress: 10, persisted: 10, deliveries: 20,
  slow: 0, bufferedBytes: 0, cpuSeconds: 1, rssBytes: 25000, p99Ms: null,
} satisfies GatewaySample;

function snapshot(sampledAt: number, gateways: GatewaySample[]): Overview {
  return { sampledAt, gateways, channels: [], brokers: [], workers: [], partitions: [],
    ring: [], placementVersion: null, changes: [], moderation: { action: 'block', phrases: [] } };
}

describe('telemetry calculations', () => {
  it('calculates rates in seconds and treats unavailable or reset counters as missing', () => {
    expect(counterRate(10, 20, 2000)).toBe(5);
    expect(counterRate(null, 20, 2000)).toBeNull();
    expect(counterRate(20, 10, 2000)).toBeNull();
    expect(counterRate(10, 10, 2000)).toBe(0);
    expect(sumReported([])).toBeNull();
  });

  it('matches counter readings by name and drops disconnected sources', () => {
    const before = snapshot(1000, [gateway, { ...gateway, id: 'gateway-2' }]);
    const latest = snapshot(3000, [{ ...gateway, deliveries: 36 }, { ...gateway, id: 'gateway-2', up: false }]);
    expect(deliveryRate(before, latest, 'deliveries')).toBe(8);
    expect(deliveryRate(before, snapshot(3000, [{ ...gateway, deliveries: 1 }]), 'deliveries')).toBeNull();
  });
});
