import { test } from 'node:test';
import assert from 'node:assert/strict';
import { segmentsCross, distanceM, fieldXp, triangleAreaHa, destroySeconds, levelInfo, localDay, cellsFor, cellOf, formatDistance } from '../shared/rules.js';

const p = (lat, lng) => ({ lat: 29.28 + lat * 0.001, lng: -81.05 + lng * 0.001 });

test('crossing links are detected', () => {
  assert.equal(segmentsCross(p(0, 0), p(10, 10), p(0, 10), p(10, 0)), true);
  assert.equal(segmentsCross(p(0, 0), p(0, 10), p(1, 0), p(1, 10)), false);
});
test('sharing an end point is not crossing, overlapping along it is', () => {
  assert.equal(segmentsCross(p(0, 0), p(10, 10), p(0, 0), p(10, 0)), false);
  assert.equal(segmentsCross(p(0, 0), p(0, 10), p(0, 10), p(0, 20)), false);
  assert.equal(segmentsCross(p(0, 0), p(0, 10), p(0, 0), p(0, 20)), true);
});
test('a link through the middle of another end touches it', () => {
  assert.equal(segmentsCross(p(0, 0), p(0, 10), p(0, 5), p(5, 5)), true);
});
test('tiny far-apart segments do not cross', () => {
  assert.equal(segmentsCross(p(0, 0), p(3, 3), p(50, 50), p(53, 47)), false);
});
test('distances, areas and XP', () => {
  assert.ok(Math.abs(distanceM({ lat: 0, lng: 0 }, { lat: 1, lng: 0 }) - 111195) < 5);
  const ha = triangleAreaHa(p(0, 0), p(0, 10), p(10, 0));
  assert.ok(ha > 50 && ha < 56, String(ha));
  assert.equal(fieldXp(4), 500);
  assert.equal(destroySeconds(0), 20);
  assert.equal(destroySeconds(3), 35);
  assert.equal(levelInfo(0).level, 1);
  assert.equal(levelInfo(250).level, 2);
  assert.equal(formatDistance(304.8), '1000 ft');
  assert.equal(formatDistance(1609.344), '1.00 mi');
});
test('the day follows the saved time zone', () => {
  const t = Date.UTC(2026, 11, 15, 3, 0);
  assert.equal(localDay(t, 'America/New_York'), '2026-12-14');
  assert.equal(localDay(t, 'UTC'), '2026-12-15');
});
test('cell lists cover a shape and fall back to the long bucket', () => {
  assert.ok(cellsFor([p(0, 0), p(1, 1)]).includes(cellOf(29.2805, -81.0495)));
  assert.deepEqual(cellsFor([{ lat: 20, lng: -90 }, { lat: 40, lng: -70 }]), [-1]);
});

test('ball meter: each attacker drains, each defender refills, equal numbers stand still', async () => {
  const { drainAt } = await import('../shared/rules.js');
  const hold = (side, from, until = 1e9) => ({ side, from, until });
  assert.equal(drainAt(0, 0, [hold(1, 0)], 5000, 20000), 5000);
  assert.equal(drainAt(0, 0, [hold(1, 0), hold(-1, 4000)], 60000, 20000), 4000);
  assert.equal(drainAt(0, 0, [hold(1, 0), hold(1, 0), hold(-1, 0)], 7000, 20000), 7000);
  assert.equal(drainAt(6000, 0, [hold(-1, 0), hold(1, 0, 2000)], 5000, 20000), 3000);
  assert.equal(drainAt(0, 0, [hold(1, 0), hold(-1, 25000)], 90000, 20000), 20000, 'an empty ball cannot be refilled');
});
