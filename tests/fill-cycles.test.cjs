const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCycles, totals, purchaseCost } = require('../fill-cycles.js');

const fill = (date, distance, litres, price, fillType, id = date) => ({ id, date, distance, litres, price, fillType });
const anchor = fill('2026-11-20', 430, 45, 2.29, 'full');
const topup = fill('2026-11-30', 826, 7.44, 2.69, 'partial');
const topup2 = fill('2026-12-02', 27, 4, 2.50, 'partial');
const full = fill('2026-12-03', 147, 50, 2, 'full');
const later = fill('2026-12-04', 70, 21, 2, 'partial');
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, a + ' ≠ ' + b);

test('the 826 km top-up counts as $20.01 and 7.44 L, never 0.90 L/100 km', () => {
  assert.equal(purchaseCost(7.44, 2.69), 20.01);
  const { cycles, pending } = buildCycles([topup, anchor]);
  assert.deepEqual(cycles, []);
  assert.deepEqual(pending, [topup]);
  const result = totals([topup], cycles);
  assert.equal(result.litres, 7.44);
  assert.equal(result.spend, 20.01);
  assert.equal(result.use, null);
  assert.equal(result.rate, null);
});

test('multiple partials close together with the next full, starting fuel excluded', () => {
  const { cycles, pending } = buildCycles([later, full, topup, anchor, topup2]);
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].end, full);
  assert.equal(cycles[0].distance, 1000);
  near(cycles[0].use, 6.144);
  near(cycles[0].rate, 13.001);
  assert.deepEqual(pending, [later]);
});

test('period purchase totals are separate from whole cycles that close in period', () => {
  const records = [anchor, topup, topup2, full, later];
  const december = x => x.date >= '2026-12-01';
  const result = totals(records.filter(december), buildCycles(records).cycles.filter(x => december(x.end)));
  assert.equal(result.spend, 152);
  assert.equal(result.litres, 75);
  near(result.use, 6.144);
  near(result.rate, 13.001);
});

test('edit and delete recalculate affected cycles, never alter source fills', () => {
  const records = [anchor, topup, topup2, full];
  const changed = records.map(f => f === topup ? { ...f, fillType: 'full' } : f);
  assert.equal(buildCycles(changed).cycles.length, 2);
  const removed = records.filter(f => f !== topup2);
  near(buildCycles(removed).cycles[0].use, 57.44 / 973 * 100);
  assert.equal(buildCycles(records.filter(f => f !== full)).cycles.length, 0);
  assert.equal(topup.fillType, 'partial');
});

test('legacy records retain existing full-fill interpretation', () => {
  const legacy = fill('2025-11-10', 500, 35, 2);
  const next = { ...legacy, id: 'next', date: '2025-11-11', fillType: null };
  const result = totals([legacy, next], buildCycles([next, legacy]).cycles);
  near(result.use, 7);
  near(result.rate, 14);
});

test('initial partials and first explicit full cannot invent a baseline', () => {
  assert.equal(buildCycles([topup, topup2, full]).cycles.length, 0);
  assert.equal(buildCycles([topup, { ...full, fillType: null }]).cycles.length, 0);
});

test('same-day fills use recorded order even if fetched out of order', () => {
  const records = [full, topup, anchor].map((f, i) => ({ ...f, date: full.date, createdAt: '2026-12-03T0' + (9 - i) + ':00:00.000Z' }));
  const { cycles } = buildCycles([records[1], records[2], records[0]]);
  assert.equal(cycles.length, 1);
  assert.equal(cycles[0].distance, 973);
});

test('a missing segment distance invalidates the whole cycle, not just that segment', () => {
  const records = [anchor, { ...topup, distance: '' }, full];
  assert.equal(buildCycles(records).cycles.length, 0);
  near(totals(records, []).spend, 45 * 2.29 + 20.01 + 100);
});

test('weighted rates use only fully known cycles; later open fills do not dilute them', () => {
  const anotherFull = fill('2026-12-04', 100, 10, 3, 'full');
  const records = [anchor, topup, topup2, full, anotherFull, { ...later, date: '2026-12-05' }];
  const result = totals(records, buildCycles(records).cycles);
  near(result.use, 71.44 / 1100 * 100);
  near(result.rate, 160.01 / 1100 * 100);
});
