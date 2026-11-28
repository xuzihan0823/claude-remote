export class ExpiringStore<T> {
  private readonly entries = new Map<string, { value: T; expiresAt: number }>();
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string, now: number): { value: T; expiresAt: number } | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.expiresAt <= now) {
      this.entries.delete(key);
      return;
    }
    return entry;
  }

  set(key: string, value: T, expiresAt: number): boolean {
    if (this.size >= this.capacity && !this.entries.has(key)) return false;
    this.entries.set(key, { value, expiresAt });
    return true;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  sweep(now: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(key);
    }
  }
}

export class RateLimiter {
  private readonly counts: ExpiringStore<number>;
  private readonly capacity: number;

  constructor(capacity: number) {
    this.capacity = capacity;
    this.counts = new ExpiringStore(capacity);
  }

  take(now: number, ...buckets: [key: string, maximum: number][]): boolean {
    const entries = buckets.map(([key]) => this.counts.get(key, now));
    const newKeys = entries.filter(entry => !entry).length;
    if (this.counts.size + newKeys > this.capacity) return false;
    for (const [i, [, maximum]] of buckets.entries()) {
      if ((entries[i]?.value ?? 0) >= maximum) return false;
    }
    for (const [i, [key]] of buckets.entries()) {
      const entry = entries[i];
      this.counts.set(key, (entry?.value ?? 0) + 1, entry?.expiresAt ?? now + 60_000);
    }
    return true;
  }

  sweep(now: number): void {
    this.counts.sweep(now);
  }
}
