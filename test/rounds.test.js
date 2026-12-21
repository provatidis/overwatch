import test from 'node:test';
import assert from 'node:assert/strict';
import { readScreen, importScreens, updateRounds } from '../scripts/rounds.mjs';
import { closedRounds, compareRounds, lastClosed, roundDates } from '../lib/rounds.js';

const day = 86400;
const monday = Date.UTC(2026, 11, 7) / 1000;
const now = monday + 8 * day + 3600;
const record = {
  observedAt: now,
  weeks: Array.from({ length: 18 }, (_, i) => [117 + i, i === 17 ? 11894 : i === 16 ? -29 : 20000]),
  cache: {}
};
const snapshot = {
  generatedAt: now,
  sources: { revenue: { ok: true, asOf: now }, buybacks: { ok: true, asOf: now } },
  revenue: [], buybacks: []
};
for (let t = monday - 17 * 7 * day; t <= monday + 7 * day; t += day) {
  snapshot.revenue.push([t, 3000]);
  snapshot.buybacks.push([t, 2400]);
}
snapshot.revenue.splice(-8, 7, ...[-7401, 10349, 13025, -11310, 35554, 24693, -30913].map((n, i) => [monday + i * day, n]));
snapshot.buybacks.at(-5)[1] = 2200;
snapshot.buybacks.at(-3)[1] = 2200;
for (let i = 117; i <= 135; i++) {
  const before = i === 135 ? 1200 : 1400;
  record.cache[roundDates(i).start] = { version: 1, optimism: [before * 1e6, (2400 - before) * 1e6], base: [0, 0] };
}

test('round 134 uses two partial Mondays and six whole UTC days, separately from the grade', async () => {
  const result = await compareRounds(record, snapshot, now);
  const r = result.rows[0];
  assert.deepEqual([r.week, r.revenue, r.buybacks, r.utcRevenue, r.utcBuybacks], [134, 11894, 16200, 33997, 16400]);
  assert.equal(r.cover, 11894 / 16200);
  assert.deepEqual([result.short, result.counted, result.missing], [2, 18, 0]);
  assert.equal(result.rows[1].revenue, -29);
  assert.equal(r.start, Date.UTC(2026, 11, 7, 15, 8, 31) / 1000);
  assert.equal(lastClosed(r.end - 1), 133);
  assert.equal(lastClosed(r.end), 134);
  assert.equal((await compareRounds(record, snapshot, now + 7 * day)).missing, 1);
});

test('missing, zero, duplicate and stale amounts never add a measured round or invent a weekly result', async () => {
  const data = structuredClone(snapshot);
  data.revenue.push([monday, 0]);
  data.buybacks.at(-4)[1] = null;
  let result = await compareRounds(record, data, now);
  assert.equal(result.rows[0].utcRevenue, null);
  assert.equal(result.rows[0].cover, null);
  assert.equal(result.counted, 17);
  data.sources.buybacks.ok = false;
  result = await compareRounds(record, data, now);
  assert.equal(result.counted, 0);
  assert.equal(result.rows[0].revenue, 11894);
  const zero = structuredClone(record);
  for (const pair of Object.values(zero.cache)) pair.optimism = [0, 0];
  const buys = snapshot.buybacks.map(([t]) => [t, 0]);
  result = await compareRounds(zero, { ...snapshot, buybacks: buys }, now);
  assert.equal(result.counted, 0);
  assert.equal(result.rows[0].cover, null);
});

test('malformed, future, incomplete and duplicate dashboard weeks fail validation', () => {
  for (const pair of [[135, 10], [133, 3], [134, null], [134, '110']]) {
    const bad = structuredClone(record);
    bad.weeks[17] = pair;
    assert.throws(() => closedRounds(bad, now));
  }
  assert.throws(() => closedRounds(record, now - 1));
  assert.throws(() => closedRounds({ ...record, weeks: record.weeks.slice(1) }, now));
});

test('read only the selected round total, including losses, with the expected dates and cutoff', () => {
  const screen = 'Monday 15:08 UTC to the next Monday\nWeek 134 · Dec 7 – Dec 14\nLIVE\nWEEK VOLUME $2,023,192 ACTIVE USERS 1,116 NEW USERS 456 REVENUE\n$11,894\nAll products\nREVENUE $12';
  assert.deepEqual(readScreen(screen, 134), [134, 11894]);
  assert.deepEqual(readScreen(screen.replace('$11,894', '−$4,094'), 134), [134, -4094]);
  for (const invalid of ['IN PROGRESS', 'Dec 15', '16:00', '—', '$1.5M']) {
    const old = invalid === 'IN PROGRESS' ? 'LIVE' : invalid === 'Dec 15' ? 'Dec 14' : invalid === '16:00' ? '15:08' : '$11,894';
    assert.throws(() => readScreen(screen.replace(old, invalid), 134));
  }
});

test('an offline refresh preserves validated results without new calls and rejects older inputs', async () => {
  const input = { saved: record, snapshot, now, breakdown: () => assert.fail('warm cache must be offline') };
  const result = await updateRounds(input);
  assert.deepEqual(result.record, record);
  assert.deepEqual(result.errors, []);
  await assert.rejects(updateRounds({ ...input, reading: { ...record, observedAt: now - 1 } }));
  const partial = { ...snapshot, generatedAt: now - 5 * 3600, sources: { buybacks: { ok: true, asOf: now - 5 * 3600 } } };
  assert.equal((await compareRounds(record, partial, now)).rows[0].cover, null);
});

test('a new closed week gets its own spend, but no invented Overtime result before import', async () => {
  const prior = structuredClone(record);
  prior.weeks.pop();
  prior.weeks.unshift([116, 1000]);
  prior.observedAt -= 7 * day;
  const waiting = await compareRounds(prior, snapshot, now);
  const r = waiting.rows[0];
  assert.deepEqual([waiting.counted, waiting.short, waiting.missing], [17, 1, 1]);
  assert.deepEqual([r.week, r.revenue, r.buybacks, r.cover, r.utcRevenue], [134, null, 16200, null, 33997]);
  const screen = 'Monday 15:08 UTC to the next Monday\nWeek 134 · Dec 7 – Dec 14\nLIVE\nWEEK VOLUME $2,023,192 ACTIVE USERS 1,116 NEW USERS 456 REVENUE\n$11,894\nAll products';
  const reading = importScreens(prior, [screen], now);
  const result = await updateRounds({ saved: prior, reading, snapshot, now });
  assert.deepEqual(result.record, record);
  assert.throws(() => importScreens(prior, [screen], roundDates(134).end - 1), /still open/);
  assert.throws(() => importScreens(prior, [screen.replace('LIVE', 'IN PROGRESS')], now));
  assert.throws(() => importScreens(prior, [screen.replace('Week 134', 'Week 135')], now));
  assert.throws(() => importScreens(prior, [screen, screen], now + 7 * day));
});

test('missing official results age out of the window without replacing the Watch series', async () => {
  const overdue = await compareRounds(record, snapshot, now + 19 * 7 * day);
  assert.deepEqual([overdue.rows.length, overdue.counted, overdue.missing], [18, 0, 18]);
  assert.ok(overdue.rows.every(row => row.revenue == null && row.cover == null));
});
