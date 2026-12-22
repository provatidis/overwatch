import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readScreen, importScreens, roundRpc, saveRounds, updateRounds } from '../scripts/rounds.mjs';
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
  assert.deepEqual(readScreen(screen.replace('$11,894', 'ě −$3,603'), 134), [134, -3603]);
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

test('one disputed Monday explains both excluded rounds and leaves UTC totals intact', async () => {
  const saved = structuredClone(record), cutoff = roundDates(134).start;
  saved.cache[cutoff].optimism[0] -= 132e6;
  saved.cache[cutoff].disagrees = { feedMicros: 2400e6, checkedAt: now };
  const result = await updateRounds({ saved, snapshot, now, breakdown: () => assert.fail('cached dispute') });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.record, saved);
  const view = await compareRounds(result.record, snapshot, now);
  assert.deepEqual(view.disagreements, [{ cutoff, feedUsd: 2400, chainUsd: 2268, weeks: [133, 134] }]);
  assert.deepEqual([view.short, view.counted, view.missing], [0, 16, 0]);
  assert.ok(view.rows.slice(0, 2).every(r => r.buybacks === null && r.cover === null));
  assert.equal(view.rows[0].utcBuybacks, 16400);
  assert.equal(view.contractsFirst, false);
  assert.equal(view.pending, 0, 'disagreements have their own feed warning');
});

test('a stale feed leaves verified contract rounds in the headline and only incomplete spending pending', async () => {
  const saved = structuredClone(record), data = structuredClone(snapshot);
  saved.receipts = {};
  for (const [t, usd] of data.buybacks) {
    const boundary = t + roundDates(134).start % day;
    const split = saved.cache[boundary] ?? { version: 1, optimism: [0, usd * 1e6], base: [0, 0] };
    saved.receipts[t] = { ...split, cutoff: saved.cache[boundary] ? boundary : t, checkedAt: now, feedMicros: usd * 1e6 };
  }
  delete saved.receipts[monday + 5 * day];
  data.sources.buybacks.ok = false;
  const result = await compareRounds(saved, data, now);
  assert.equal(result.contractsFirst, true);
  assert.equal(result.counted, 0);
  assert.equal(result.onchainCount, 17);
  assert.equal(result.pending, 1);
  const next = await compareRounds(saved, data, now + 7 * day);
  assert.equal(next.missing, 1);
  assert.equal(next.pending, 1, 'a missing revenue warning does not also count as missing spend');
});

test('a disputed Friday keeps both spend figures and excludes only its round from the coverage count', async () => {
  const saved = structuredClone(record), data = structuredClone(snapshot);
  const friday = Date.UTC(2026, 9, 2) / 1000;
  const { week, start, end } = closedRounds(saved, now).find(row => row.start < friday && row.end > friday);
  data.buybacks.find(([t]) => t === friday)[1] = 2332;
  const before = await compareRounds(saved, data, now);
  const feedRow = before.rows.find(r => r.week === week);
  assert.equal(feedRow.checkedDays, 0);
  assert.equal(feedRow.receiptBuybacks, null);
  assert.equal(before.counted, 18);
  saved.receipts = {};
  for (const [t, usd] of data.buybacks) {
    if (t + day <= start || t > end) continue;
    const cutoff = Math.floor(start / day) * day === t ? start : Math.floor(end / day) * day === t ? end : t;
    const split = cutoff === t ? { version: 1, optimism: [0, (t === friday ? 2200 : usd) * 1e6], base: [0, 0] } : saved.cache[cutoff];
    saved.receipts[t] = { ...split, cutoff, feedMicros: usd * 1e6, checkedAt: now };
  }
  const after = await compareRounds(saved, data, now), r = after.rows.find(r => r.week === week);
  assert.deepEqual(after.receiptDifferences, [{ day: friday, feedUsd: 2332, chainUsd: 2200, weeks: [week] }]);
  assert.equal(after.counted, 17);
  assert.equal(after.onchainCount, 1);
  assert.equal(after.pending, 17, 'feed coverage does not hide missing contract readings');
  assert.equal(after.onchainShort, Number(r.revenue < r.receiptBuybacks));
  assert.equal(r.checkedDays, 8);
  assert.equal(r.receiptBuybacks, feedRow.buybacks - 132);
  assert.equal(r.receiptCover, r.revenue / r.receiptBuybacks);
  assert.equal(r.feedCover, feedRow.cover);
  assert.equal(r.cover, null);
  const { record: refreshed } = await updateRounds({ saved, snapshot: data, now, maxReceiptDays: 0 });
  assert.deepEqual(refreshed.receipts, saved.receipts);
});

test('the weekly reader falls back immediately and skips a stalled provider for this run only', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    if (calls.length === 1) throw new DOMException('Request expired', 'TimeoutError');
    return Response.json({ result: [] });
  });
  const rpc = roundRpc(), args = ['optimism', 'eth_getLogs', [{}]];
  assert.deepEqual(await rpc(...args), []);
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0], calls[1]);
  await rpc(...args);
  assert.equal(calls[2], calls[1]);
  await roundRpc()(...args);
  assert.equal(calls[3], calls[0]);
});

test('daily receipt checkpoints survive serialization and do not require a separate chain breakdown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'round-receipts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'data'));
  const file = pathToFileURL(join(dir, 'data', 'rounds.json'));
  const saved = structuredClone(record), closing = roundDates(134).end;
  delete saved.cache[closing];
  const head = { number: now, timestamp: now };
  const progress = [];
  const result = await updateRounds({
    saved, snapshot, now, maxReceiptDays: 2, blocks: { optimism: head, base: head },
    breakdown: async () => { throw new Error('unavailable'); },
    rpc: async (_chain, method, params) => method === 'eth_getBlockByNumber'
      ? { number: params[0], timestamp: params[0] } : [],
    checkpoint: async reading => {
      await saveRounds(file, reading);
      progress.push(JSON.parse(await readFile(file, 'utf8')));
    }
  });
  assert.ok(result.errors.some(e => e.includes('chain breakdown')));
  const newest = Math.floor(closing / day) * day;
  assert.deepEqual(Object.keys(result.record.receipts).map(Number), [newest - day, newest]);
  assert.deepEqual(progress.at(-2).receipts[newest].optimism, [0, 0]);
  assert.deepEqual(progress.at(-1), result.record);
});

test('a stopped job keeps its latest split on disk and resumes with the older Monday', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rounds-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'data'));
  const file = pathToFileURL(join(dir, 'data', 'rounds.json'));
  const saved = structuredClone(record);
  const latest = roundDates(134).end, oldest = roundDates(117).start;
  delete saved.cache[oldest];
  delete saved.cache[latest];
  await saveRounds(file, saved);
  // Empty log responses disagree with the feed. A successful read of both
  // chains should be saved immediately, even when it cannot supply a grade.
  const head = { number: now, timestamp: now }, days = new Set();
  const input = {
    snapshot, now, blocks: { optimism: head, base: head }, breakdown: async () => [],
    rpc: async (chain, method, params) => {
      if (method === 'eth_getBlockByNumber') return { number: params[0], timestamp: params[0] };
      assert.equal(method, 'eth_getLogs');
      days.add(Math.floor(Number(params[0].fromBlock) / day));
      return [];
    }
  };
  await assert.rejects(updateRounds({ ...input, saved, checkpoint: async progress => {
    await saveRounds(file, progress);
    throw new Error('simulated interruption');
  } }), /simulated interruption/);
  assert.deepEqual([...days], [Math.floor(latest / day)]);
  const progress = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(progress.cache[latest].disagrees.feedMicros, 2400e6);
  assert.equal(progress.cache[oldest], undefined);
  assert.equal(Object.keys(progress.cache).length, 18);
  days.clear();
  const resumed = await updateRounds({ ...input, saved: progress });
  assert.deepEqual([...days], [Math.floor(oldest / day)]);
  assert.deepEqual(resumed.errors, []);
  assert.equal(resumed.disagreements.length, 2);
  assert.equal(Object.keys(resumed.record.cache).length, 19);
});
