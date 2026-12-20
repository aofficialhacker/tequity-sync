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
  take(): Promise<void>;
  /**
   * With a guard: the guard runs INSIDE the caller's turn, after the wait, and the spacing is
   * measured from when it finished, i.e. right before the request leaves. Running the guard after
   * take() let a slow guard (a database transaction) push one call late while the next one left on
   * time: six calls inside one second at a cap of 5 (review round 2, #2). A 429 pause that arrives
   * while the guard runs is honoured: the turn waits again and re-runs the guard.
   * Returns false (and uses no slot) when the guard says not to send.
   * Cost: guards run one at a time. Full speed needs a guard under half an interval (6.4 ms at 80/s);
   * a slower one lowers throughput but never breaks the spacing.
   */
  take(guard: () => Promise<boolean>, ready?: () => boolean): Promise<boolean>;
  /**
   * `ready` is a cheap, synchronous re-check run at the very moment of release (after the early
   * guard and the wait for the slot). The worker uses it to re-check that Salesforce is still
   * healthy: the breaker may open in the few ms between the guard and the slot (review round 4, #1).
   */
  take(guard?: () => Promise<boolean>, ready?: () => boolean): Promise<void | boolean> {
    // The guard starts up to `lead` ms BEFORE the slot, so its own duration does not stretch the
    // spacing: with the guard after the slot, each call cost interval + guard time, and a 3 ms guard
    // cut 76.9 calls/s to about 62 (review round 3, #12). The call still leaves no earlier than the
    // slot. A guard slower than `lead` only delays that call; the spacing guarantee never depends on it.
    const lead = guard ? this.interval / 2 : 0;
    const turn = this.chain.then(async () => {
      for (;;) {
        for (;;) {
          const wait = Math.max(this.lastRelease + this.interval - lead, this.pausedUntil) - Date.now();
          if (wait <= 0) break;
          await sleep(wait); // re-checks after waking: a 429 pause may have arrived meanwhile
        }
        if (guard && !(await guard())) return false;
        for (;;) {
          const early = this.lastRelease + this.interval - Date.now();
          if (early <= 0 || Date.now() < this.pausedUntil) break;
          await sleep(early); // the guard finished before the slot: wait for the slot itself
        }
        if (Date.now() < this.pausedUntil) continue; // paused while the guard ran: wait, then re-check
        if (ready && !ready()) return false;
        this.lastRelease = Date.now();
        return true;
      }
    });
    this.chain = turn.then(() => undefined, () => undefined);
    return guard ? turn : turn.then(() => undefined);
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
