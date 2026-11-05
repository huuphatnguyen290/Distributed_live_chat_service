import { createHash } from 'node:crypto';

type Point = { hash: bigint; nodeId: string };

export function hashKey(key: string): bigint {
  return createHash('sha256').update(key).digest().readBigUInt64BE(0);
}

export function partitionFor(channelId: string, count: number): number {
  if (!Number.isSafeInteger(count) || count < 1) throw new RangeError('Invalid partition count');
  return Number(hashKey(channelId) % BigInt(count));
}

export class HashRing {
  private readonly nodes = new Map<string, number>();
  private readonly virtualNodes: number;
  private readonly hash: (value: string) => bigint;
  private points: Point[] = [];

  constructor(virtualNodes = 128, hash = hashKey) {
    if (!Number.isSafeInteger(virtualNodes) || virtualNodes < 1 || virtualNodes > 65536) {
      throw new RangeError('Invalid virtual node count');
    }
    this.virtualNodes = virtualNodes;
    this.hash = hash;
  }

  addNode(nodeId: string, weight = 1): void {
    if (!nodeId || !Number.isSafeInteger(weight) || weight < 1 || weight * this.virtualNodes > 65536) {
      throw new RangeError('Invalid node ID or weight');
    }
    if (this.nodes.get(nodeId) === weight) return;
    this.nodes.set(nodeId, weight);
    this.rebuild();
  }

  removeNode(nodeId: string): void {
    if (this.nodes.delete(nodeId)) this.rebuild();
  }

  getNodes(): string[] {
    return [...this.nodes.keys()].sort();
  }

  samplePoints(limit: number): { worker: string; position: number }[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid point sample size');
    const count = Math.min(limit, this.points.length);
    return Array.from({ length: count }, (_, index) => {
      const { hash, nodeId } = this.points[Math.floor(index * this.points.length / count)]!;
      return { worker: nodeId, position: Number(hash >> 11n) / 2 ** 53 };
    });
  }

  getNode(channelId: string): string {
    if (!this.points.length) throw new Error('Hash ring has no nodes');
    const hash = this.hash(channelId);
    let low = 0;
    let high = this.points.length;
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (this.points[mid]!.hash < hash) low = mid + 1;
      else high = mid;
    }
    return this.points[low === this.points.length ? 0 : low]!.nodeId;
  }

  private rebuild(): void {
    const points: Point[] = [];
    for (const nodeId of this.getNodes()) {
      const count = this.virtualNodes * this.nodes.get(nodeId)!;
      for (let replica = 0; replica < count; replica++) {
        points.push({ nodeId, hash: this.hash(JSON.stringify([nodeId, replica])) });
      }
    }
    // Stable sorting keeps lexical node ID order for equal hash positions.
    this.points = points.sort((left, right) => left.hash < right.hash ? -1 : left.hash > right.hash ? 1 : 0);
  }
}
