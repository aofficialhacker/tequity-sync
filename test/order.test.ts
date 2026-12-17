import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareVersion, PRIORITY, wins } from '../src/core/order.ts';

test('later time wins regardless of source', () => {
  const sf = { at: 2000, priority: PRIORITY.salesforce, eventKey: 'evt_b' };
  const portal = { at: 1000, priority: PRIORITY.portal, eventKey: 'portal:a' };
  assert.equal(compareVersion(sf, portal), 1);
  assert.equal(wins(portal, sf), false);
});

test('exact-time tie goes to the portal (A7)', () => {
  const sf = { at: 1000, priority: PRIORITY.salesforce, eventKey: 'evt_z' };
  const portal = { at: 1000, priority: PRIORITY.portal, eventKey: 'portal:a' };
  assert.equal(wins(portal, sf), true);
  assert.equal(wins(sf, portal), false);
});

test('same time and source: event key decides, deterministically', () => {
  const a = { at: 1000, priority: 1, eventKey: 'evt_1' };
  const b = { at: 1000, priority: 1, eventKey: 'evt_2' };
  assert.equal(compareVersion(a, b), -1);
  assert.equal(compareVersion(b, a), 1);
  assert.equal(wins(a, a), false, 'the same event never "wins" over itself');
});

test('anything wins over no current value', () => {
  assert.equal(wins({ at: 0, priority: 1, eventKey: 'x' }, null), true);
});
