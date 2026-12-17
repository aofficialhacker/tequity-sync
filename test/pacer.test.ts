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

test('a 429 pause holds every caller back', async () => {
  const pacer = new Pacer(100);
  pacer.pause(300);
  const t0 = Date.now();
  await pacer.take();
  assert.ok(Date.now() - t0 >= 290);
});
