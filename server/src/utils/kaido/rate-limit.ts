/** Allows each key a number of uses in a sliding window. Kept in memory. */
export class RateLimiter {
  private uses = new Map<string, number[]>()

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Counts a use, or returns false when the key has had its share. */
  take(key: string, now = Date.now()): boolean {
    this.forgetOld(now)
    const uses = this.uses.get(key) ?? []
    if (uses.length >= this.max) return false
    this.uses.set(key, [...uses, now])
    return true
  }

  /** Gives a use back, for something that did not go through. */
  giveBack(key: string): void {
    this.uses.get(key)?.pop()
  }

  private forgetOld(now: number): void {
    this.uses.forEach((uses, key) => {
      const recent = uses.filter((at) => now - at < this.windowMs)
      if (recent.length) this.uses.set(key, recent)
      else this.uses.delete(key)
    })
  }
}
