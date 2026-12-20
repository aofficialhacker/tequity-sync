import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Pacer } from '../src/outbound/pacer.ts';

function maxInRollingSecond(times: number[]): number {
  let max = 0;
  for (const t of times) max = Math.max(max, times.filter((x) => x > t - 1000 && x <= t).length);
  return max;
}

test('no rolling second ever holds more than the rate, even with many concurrent callers', async () => {
  const pacer = new Pacer(20);
  const times: number[] = [];
  const start = Date.now();
  await Promise.all(Array.from({ length: 45 }, async () => {
    await pacer.take();
    times.push(Date.now());
  }));
  assert.ok(maxInRollingSecond(times) <= 20, `max in a rolling second was ${maxInRollingSecond(times)}`);
  assert.ok(Date.now() - start >= 44 * 50, 'calls were spread out, not burst');
});

test('a slow guard cannot bunch calls: spacing is measured from when the guard finished (review round 2, #2)', async () => {
  // At 5/s: the first guard takes 150 ms, the others are instant. Sends leave when take() resolves.
  const pacer = new Pacer(5);
  const sent: number[] = [];
  let first = true;
  await Promise.all(Array.from({ length: 6 }, async () => {
    const ok = await pacer.take(async () => {
      if (first) {
        first = false;
        await new Promise((r) => setTimeout(r, 150));
      }
      return true;
    });
    if (ok) sent.push(Date.now());
  }));
  assert.ok(maxInRollingSecond(sent) <= 5, `max in a rolling second was ${maxInRollingSecond(sent)}`);
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i] - sent[i - 1] >= 195, `gap ${i} was ${sent[i] - sent[i - 1]} ms`);
});

test('a guard shorter than half a slot costs no throughput (review round 3, #12)', async () => {
  // 20/s = 51 ms slots. Compared with the same 10 calls WITHOUT a guard on this machine, because timer
  // overshoot differs by OS (Windows sleeps often run ~10 ms long). A 20 ms guard run after each
  // slot, as before the fix, would add about 9 x 20 = 180 ms.
  async function run(guardMs: number | null): Promise<number[]> {
    const pacer = new Pacer(20);
    const sent: number[] = [];
    await Promise.all(Array.from({ length: 10 }, async () => {
      if (guardMs === null) {
        await pacer.take();
        sent.push(Date.now());
      } else if (await pacer.take(async () => { await new Promise((r) => setTimeout(r, guardMs)); return true; })) sent.push(Date.now());
    }));
    return sent;
  }
  const plain = await run(null);
  const guarded = await run(20);
  const spanOf = (s: number[]) => s[s.length - 1] - s[0];
  assert.ok(spanOf(guarded) < spanOf(plain) + 60, `guarded ${spanOf(guarded)} ms vs unguarded ${spanOf(plain)} ms`);
  assert.ok(maxInRollingSecond(guarded) <= 20);
  for (let i = 1; i < guarded.length; i++) assert.ok(guarded[i] - guarded[i - 1] >= 49, `gap ${i} was ${guarded[i] - guarded[i - 1]} ms`);
});

test('a 429 pause that arrives WHILE the guard runs: the turn waits it out, re-checks, then goes (review round 4, #9)', async () => {
  const pacer = new Pacer(10);
  let calls = 0;
  let pausedAt = 0;
  const ok = await pacer.take(async () => {
    calls++;
    if (calls === 1) {
      pausedAt = Date.now();
      pacer.pause(300);
    }
    return true;
  });
  const releasedAt = Date.now();
  assert.equal(ok, true);
  assert.equal(calls, 2, 'the guard is run again after the pause');
  assert.ok(releasedAt - pausedAt >= 295, `released ${releasedAt - pausedAt} ms after the pause began`);
});

test('a guard whose ready-check fails at the release moment sends nothing (review round 4, #1)', async () => {
  const pacer = new Pacer(10);
  assert.equal(await pacer.take(async () => true, () => false), false);
});

test('a guard that says no uses no slot', async () => {
  const pacer = new Pacer(5);
  await pacer.take(); // uses the first slot
  const t0 = Date.now();
  assert.equal(await pacer.take(async () => false), false);
  const t1 = Date.now();
  await pacer.take(); // must still wait only one interval after the FIRST call, not two
  assert.ok(Date.now() - t0 < 2 * 204, `a refused turn consumed a slot (${Date.now() - t0} ms)`);
  // a guarded turn starts its check half a slot early (102 ms), never sooner
  assert.ok(t1 - t0 >= 95, `the refused turn still waited for its early-check point (${t1 - t0} ms)`);
});

test('a 429 pause holds every caller back', async () => {
  const pacer = new Pacer(100);
  pacer.pause(300);
  const t0 = Date.now();
  await pacer.take();
  assert.ok(Date.now() - t0 >= 290);
});
