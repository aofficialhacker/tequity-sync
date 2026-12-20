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

test('a guard shorter than half a slot costs no throughput: it runs BEFORE the slot (review round 3, #12)', async () => {
  // This checks the mechanism, not wall-clock totals: comparing the spans of two timed runs failed
  // when the machine was busy (found while testing the release bundle), because load shifts the
  // two runs differently. 4/s gives 255 ms slots; a guarded turn starts its check up to 127 ms early.
  // A guard run AFTER the slot (the old behaviour) would start at or after the slot and stretch
  // every gap by its own 20 ms.
  const pacer = new Pacer(4);
  const guardStarts: number[] = [];
  const releases: number[] = [];
  await Promise.all(Array.from({ length: 5 }, async () => {
    const ok = await pacer.take(async () => {
      guardStarts.push(Date.now());
      await new Promise((r) => setTimeout(r, 20));
      return true;
    });
    if (ok) releases.push(Date.now());
  }));
  for (let i = 1; i < releases.length; i++) {
    const slot = releases[i - 1] + 255;
    // well before its slot (expected about 127 ms early; up to ~95 ms of timer lateness still passes)
    assert.ok(guardStarts[i] <= slot - 30, `check ${i} started ${guardStarts[i] - slot} ms relative to its slot; expected well before it`);
    assert.ok(releases[i] - releases[i - 1] >= 254, `gap ${i} was ${releases[i] - releases[i - 1]} ms (spacing must hold)`);
  }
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
