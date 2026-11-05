import { describe, expect, it } from 'vitest';
import { aggregateChannels, parseMetrics, parseTargets } from './observations.ts';

describe('observations', () => {
  it('keeps configured service identities unique for local ports', () => {
    expect(parseTargets('http://localhost:8080,http://localhost:8081,gateway-3=http://gateway-3:8080')).toEqual([
      { id: 'localhost:8080', origin: 'http://localhost:8080' },
      { id: 'localhost:8081', origin: 'http://localhost:8081' },
      { id: 'gateway-3', origin: 'http://gateway-3:8080' },
    ]);
  });

  it('preserves real fractional gauges and skips invalid or repeated labelled values', () => {
    const metrics = parseMetrics([
      '# TYPE chat_gateway_delivery_p99_ms gauge',
      'chat_gateway_delivery_p99_ms 2.35',
      'chat_websocket_connections 3 1000',
      'other_metric{worker="one"} 4',
      'chat_gateway_ingress_total NaN',
    ].join('\n'));
    expect([...metrics]).toEqual([
      ['chat_gateway_delivery_p99_ms', 2.35],
      ['chat_websocket_connections', 3],
    ]);
  });

  it('sums room viewers across gateway snapshots and resolves observed ownership', () => {
    const snapshots = [[{ id: 'general', name: 'General', viewers: 2 }], [
      { id: 'general', name: 'General', viewers: 3 }, { id: 'random', name: 'Random', viewers: 0 },
    ]];
    const partitions = [{ id: 0, worker: 'worker-1', desired: 'worker-2', lag: 1 }];
    expect(aggregateChannels(snapshots, (id) => id === 'general' ? 0 : 1, partitions)).toEqual([
      { id: 'general', name: 'General', viewers: 5, partition: 0, worker: 'worker-1' },
      { id: 'random', name: 'Random', viewers: 0, partition: 1, worker: null },
    ]);
  });
});
