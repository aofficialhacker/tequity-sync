// R11: one budget for EVERY call we make to Salesforce (creates, updates, retries, re-reads, feed pages).
//
// Calls are spaced evenly: each one starts at least `interval` after the previous one.
// A token bucket holding `rate` tokens would let `rate` calls go at once after an idle moment and
// `rate` more as it refills: about 2x the cap inside one rolling second. Even spacing guarantees
// that any rolling one-second window holds at most `rate` calls. The 2% margin absorbs network
// jitter that can squeeze two calls closer together on the way to Salesforce.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Pacer {
  private readonly interval: number;
  private lastRelease = -Infinity;
  private pausedUntil = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(readonly ratePerSecond: number, margin = 1.02) {
    if (!(ratePerSecond > 0)) throw new Error('rate must be > 0');
    this.interval = (1000 / ratePerSecond) * margin;
  }

  /**
   * Wait for this caller's turn. Callers queue on a promise chain and each release is spaced from
   * the ACTUAL time of the previous release. (A first version reserved slots in advance from
   * planned times: when the event loop ran late, every overdue caller fired at once, which is
   * exactly the burst this class exists to prevent. The unit test caught it under load.)
   */
  take(): Promise<void> {
    const turn = this.chain.then(async () => {
      for (;;) {
        const wait = Math.max(this.lastRelease + this.interval, this.pausedUntil) - Date.now();
        if (wait <= 0) break;
        await sleep(wait); // re-checks after waking: a 429 pause may have arrived meanwhile
      }
      this.lastRelease = Date.now();
    });
    this.chain = turn.catch(() => undefined);
    return turn;
  }

  /** Salesforce said slow down (429 Retry-After): pause every caller, keep the work. */
  pause(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return; // a NaN here used to poison every later wait
    this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms);
  }

  get paused(): boolean {
    return Date.now() < this.pausedUntil;
  }
}
