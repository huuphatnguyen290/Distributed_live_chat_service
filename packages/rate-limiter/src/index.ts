export class TokenBucket {
  private tokens: number;
  private last: number;
  readonly rate: number;
  readonly capacity: number;

  constructor(rate: number, capacity: number, now = performance.now()) {
    this.rate = rate;
    this.capacity = capacity;
    this.tokens = capacity;
    this.last = now;
  }

  private refill(now: number) {
    if (now <= this.last) return;
    this.tokens = Math.min(this.capacity, this.tokens + (now - this.last) * this.rate / 1000);
    this.last = now;
  }

  canTake(now: number): boolean {
    this.refill(now);
    return this.tokens >= 1;
  }

  isFull(now: number): boolean {
    this.refill(now);
    return this.tokens === this.capacity;
  }

  take(): void {
    this.tokens--;
  }
}

export function takeFrom(buckets: readonly TokenBucket[], now = performance.now()): boolean {
  if (!buckets.every((bucket) => bucket.canTake(now))) return false;
  for (const bucket of buckets) bucket.take();
  return true;
}
