const COOLDOWN_MS = 3_000;

/** One local attempt at a time, plus a short replay window after settlement. */
export class StaffScanReplayGuard {
  private pending: string | null = null;
  private recent = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  begin(raw: string): boolean {
    if (this.pending !== null) return false;
    const now = this.now();
    for (const [key, until] of this.recent) if (until <= now) this.recent.delete(key);
    if (this.recent.has(raw)) return false;
    this.pending = raw;
    return true;
  }

  finish(raw: string) {
    if (this.pending !== raw) return;
    this.pending = null;
    this.recent.delete(raw);
    this.recent.set(raw, this.now() + COOLDOWN_MS);
    while (this.recent.size > 32) this.recent.delete(this.recent.keys().next().value!);
  }

  clear() {
    this.pending = null;
    this.recent.clear();
  }
}
