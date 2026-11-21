/** Fixed-window, in-memory rate limiter. Fine for a single server process. */
export class RateLimiter {
  #limit: number;
  #windowMs: number;
  #hits = new Map<string, { count: number; resetAt: number }>();

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** Records a hit. Returns false when the key is over its limit. */
  hit(key: string): boolean {
    const now = Date.now();
    let entry = this.#hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + this.#windowMs };
      this.#hits.set(key, entry);
    }
    entry.count++;
    if (this.#hits.size > 50_000) {
      for (const [k, v] of this.#hits) if (v.resetAt <= now) this.#hits.delete(k);
    }
    return entry.count <= this.#limit;
  }
}
