import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY, completeDays, snapshotDays, aggregate, parseTreasury, computeStats, computeChecks, computeFlows,
  readingsFromHistory, overReadingsFromHistory, voterGroup, FIRST_COMPARABLE
} from '../lib/metrics.js';
import { houseEvidenceMarkdown } from '../lib/house-evidence.js';
import { METHOD_CHANGE, OVER } from '../lib/config.js';
import { times } from '../lib/format.js';

const day = (y, m, d) => Date.UTC(y, m - 1, d) / 1000;
const series = (from, to, v) => { const out = []; for (let t = from; t <= to; t += DAY) out.push({ t, v: typeof v === 'function' ? v(t) : v }); return out; };
const check = (checks, id) => checks.find(c => c.id === id);

test('completeDays drops the day still in progress', () => {
  const s = series(day(2026, 11, 18), day(2026, 11, 20), 1);
  const now = day(2026, 11, 20) + 4 * 3600;
  assert.deepEqual(completeDays(s, now).map(p => p.t), [day(2026, 11, 18), day(2026, 11, 19)]);
});

test('cached daily figures require a valid source time no later than their snapshot', () => {
  const rows = [[DAY, 0], [2 * DAY, 25]];
  assert.deepEqual(snapshotDays(rows, { ok: false, asOf: 2 * DAY }, 3 * DAY), [{ t: DAY, v: 0 }]);
  for (const source of [undefined, { asOf: null }, { asOf: 4 * DAY }]) {
    assert.equal(snapshotDays(rows, source, 3 * DAY), null);
  }
});

test('aggregate marks periods that are still running or start mid-way', () => {
  const rev = series(day(2026, 9, 15), day(2026, 11, 19), 100);
  const months = aggregate(rev, [], 'month');
  assert.equal(months[0].partial, true);   // September starts on the 15th
  assert.equal(months[1].partial, false);  // October is complete
  assert.equal(months[2].partial, true);   // November is running
  assert.equal(months[1].rev, 3100);
});

test('parseTreasury splits stablecoins, majors and own tokens, and skips -OwnTokens keys', () => {
  const rows = parseTreasury({ chainTvls: {
    Ethereum: { tokensInUsd: [{ date: day(2026, 11, 1), tokens: { USDC: 100, USDT: 50, WETH: 30, OVER: 999, ARB: 5 } }] },
    'Ethereum-OwnTokens': { tokensInUsd: [{ date: day(2026, 11, 1), tokens: { THALES: 777 } }] },
    OwnTokens: { tvl: [{ date: day(2026, 11, 1), totalLiquidityUSD: 777 }] }
  } });
  assert.deepEqual(rows, [{ t: day(2026, 11, 1), stable: 150, major: 30, other: 5, own: 777 }]);
});

test('house result trend waits until both 90-day windows are after the method change', () => {
  const rev = series(day(2026, 7, 1), day(2026, 11, 19), 6000);
  const pending = check(computeChecks(computeStats({ rev })), 'trend');
  assert.equal(pending.state, 'pending');
  assert.match(pending.text, /17 Jan 2027/);

  const lastT = FIRST_COMPARABLE - DAY;
  const steady = check(computeChecks(computeStats({ rev: series(METHOD_CHANGE, lastT, 6000) })), 'trend');
  assert.equal(steady.state, 'good');
  const dropped = check(computeChecks(computeStats({ rev: series(METHOD_CHANGE, lastT, t => (t > lastT - 90 * DAY ? 4000 : 6000)) })), 'trend');
  assert.equal(dropped.state, 'alert'); // −33%
});

test('a losing 90 days is an alert whatever the comparison', () => {
  const rev = series(day(2026, 8, 1), day(2026, 11, 19), -100);
  assert.equal(check(computeChecks(computeStats({ rev })), 'trend').state, 'alert');
});

test('buyback cover is graded on 90 days, and fixes both ends of the old share check', () => {
  const cover = (r, b) => check(computeChecks(computeStats({ rev: series(day(2026, 8, 1), day(2026, 11, 19), r), buy: series(day(2026, 8, 1), day(2026, 11, 19), b) })), 'cover');
  assert.equal(cover(6000, 2000).state, 'good');       // 3.0×
  assert.equal(cover(9000, 2300).state, 'good');       // 3.9×: a strong quarter, which the old share check called Watch
  assert.equal(cover(2600, 2300).state, 'watch');      // 1.1×: buybacks take 88%, which the old share check called Healthy
  const short = cover(2000, 2300);                     // 0.87×: the treasury tops buybacks up
  assert.equal(short.state, 'alert');
  assert.match(short.text, /topped them up/);
  assert.match(short.short, /not covered/);
  const loss = cover(-100, 2300);
  assert.equal(loss.state, 'alert');
  assert.match(loss.short, /House lost/);
});

test('buyback cover: a losing week is context, not the grade', () => {
  const lastT = day(2026, 11, 19);
  const rev = series(day(2026, 8, 1), lastT, t => (t > lastT - 7 * DAY ? -1000 : 6000));
  const buy = series(day(2026, 8, 1), lastT, 2000);
  const s = computeStats({ rev, buy });
  const c = check(computeChecks(s), 'cover');
  assert.equal(c.state, 'good');
  assert.match(c.text, /over 7 days the house lost \$7\.0K/);
  assert.equal(s.coverWeeksShort, 1);
  assert.ok(s.coverWeeks >= 15);
  assert.match(c.text, /1 of \d+ weeks didn’t cover/);
});

test('incomplete or duplicate UTC dates cannot change the buyback cover grade', () => {
  const end = day(2026, 12, 20);
  const rev = series(end - 179 * DAY, end, 6000);
  const buy = series(end - 179 * DAY, end, 2300);
  for (const mutate of [rows => rows.splice(-45, 1), rows => { rows.at(-45).t = rows.at(-46).t; },
    rows => { rows.at(-45).v = null; }]) {
    const altered = structuredClone(buy);
    mutate(altered);
    const stats = computeStats({ rev, buy: altered });
    assert.equal(stats.buy90, null);
    assert.equal(stats.buy30, 69000);
    assert.equal(check(computeChecks(stats), 'cover').state, 'unknown');
    assert.equal(computeStats({ rev: altered, buy }).rev90, null);
  }
  buy.at(-8).v = 0;
  assert.equal(computeStats({ rev, buy }).buy90, 89 * 2300);
});

test('missing history cannot invent a losing week or a zero minimum coverage', () => {
  const end = METHOD_CHANGE + 119 * DAY;
  const rev = series(METHOD_CHANGE, end, 6000);
  const buy = series(METHOD_CHANGE, end, 2000);
  const good = computeStats({ rev, buy });
  rev.splice(-4, 1);
  const withGap = computeStats({ rev, buy });
  assert.equal(withGap.coverWeeks, good.coverWeeks - 1);
  assert.equal(withGap.coverWeeksShort, 0);
  assert.equal(withGap.coverMin90, 3);
});

test('multiples round down, so a figure never shows at a threshold it hasn’t reached', () => {
  assert.equal(times(1.49), '1.4×');
  assert.equal(times(1.5), '1.5×');
  assert.equal(times(3.08), '3.0×');
  assert.equal(times(12.7), '12×');
  assert.equal(times(-0.5), '−0.5×');
  assert.equal(times(null), '—');
});

test('buybacks that stop before the last revenue day are not counted as zero', () => {
  const rev = series(day(2026, 8, 1), day(2026, 11, 19), 6000);
  const buy = series(day(2026, 8, 1), day(2026, 11, 15), 2300);
  assert.equal(check(computeChecks(computeStats({ rev, buy })), 'cover').state, 'unknown');
});

test('every check has a short line for the summary and a reason line for newcomers', () => {
  const rev = series(day(2026, 8, 1), day(2026, 11, 19), 6000);
  const buy = series(day(2026, 8, 1), day(2026, 11, 19), 2000);
  const treasury = series(day(2026, 9, 1), day(2026, 11, 19), 2_000_000).map(p => ({ t: p.t, stable: p.v }));
  const filled = computeChecks(computeStats({ rev, buy, treasury }));
  const empty = computeChecks(computeStats({}));
  for (const c of [...filled, ...empty]) assert.ok(c.short && c.short.length <= 40, `${c.id}: ${c.short}`);
  assert.equal(check(filled, 'cover').short, 'Buybacks covered 3.0× in 90 days');
  for (const c of [...filled, ...empty]) assert.ok(c.why && c.why.length > 20, `${c.id} has no reason line`);
});

test('buyback rate: cut, pause and raise', () => {
  const rev = series(day(2026, 8, 1), day(2026, 11, 19), 6000);
  const last7 = day(2026, 11, 13);
  const rate = v => check(computeChecks(computeStats({ rev, buy: series(day(2026, 8, 1), day(2026, 11, 19), t => (t >= last7 ? v : 2300)) })), 'rate');
  assert.equal(rate(2300).state, 'good');
  assert.equal(rate(1500).state, 'watch');
  assert.equal(rate(800).state, 'alert');
  assert.equal(rate(0).state, 'alert');
  assert.match(rate(0).text, /No buybacks/);
  const raised = rate(3500);
  assert.equal(raised.state, 'good');
  assert.ok(raised.value >= 1.2);
  assert.match(raised.text, /step up/);
});

const raw = n => String(BigInt(n) * 10n ** 18n);
const eventHash = n => '0x' + n.toString(16).padStart(64, '0');
const address = n => '0x' + n.toString(16).padStart(40, '0');
function houseRow(date, change = {}) {
  const block = Number(date.slice(-2)) * 100;
  const row = { date, def: 4, treasuryOver: 15_000_000, adminOver: 2_000_000, bettingOver: 700_000, gamesOver: 400_000,
    buybackInventory: 500_000, float: 30_000_000,
    houseTransfers: { startDate: '2026-11-20', asOf: Date.parse(date) / 1000 + 3600,
      blocks: Object.fromEntries(['ethereum', 'optimism', 'arbitrum', 'base'].map(chain => [chain, {number: block, hash: eventHash(block)}])),
      boughtRaw: '0', burnedRaw: '0', events: [] }, ...change };
  row.houseOver = row.treasuryOver + row.adminOver + row.bettingOver + row.gamesOver;
  return row;
}
function transfer(kind, amount, chain = 'optimism', logIndex = 0, block = 2085) {
  return { kind, amount: raw(amount), chain, logIndex, block, txHash: eventHash(block + logIndex), from: address(1), to: address(2) };
}
const houseStats = (...rows) => computeStats({ overReadings: overReadingsFromHistory(rows) });
const houseGrade = (...rows) => check(computeChecks(houseStats(...rows)), 'houseOver');

test('house outflow uses executed purchases and house-funded burns independently of prices and dollar series', () => {
  const base = houseRow('2026-11-20');
  const pending = houseGrade(base);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.short, pending.title + ' · pending');
  const next = houseRow('2026-11-21', { treasuryOver: 14_700_000, buybackInventory: 10_000, burned: 99_000_000 });
  const buy = transfer('purchase', 10_000), burn = transfer('burn', 800_000, 'ethereum');
  const handover = { ...transfer('internal', 500_000, 'optimism', 1), from: OVER.buybackContracts.optimism, to: OVER.treasury[0] };
  Object.assign(next.houseTransfers, { boughtRaw: raw(10_000), burnedRaw: raw(800_000), events: [buy, handover, burn, handover] });
  const flat = houseGrade(base, next);
  assert.equal(flat.state, 'good');
  assert.equal(flat.value, 0);
  assert.equal(flat.short, flat.title + ' · 0 OVER');
  assert.match(flat.text, /Estimated net house outflow was 0 OVER/);
  const evidence = houseStats(base, next).overEvidence;
  assert.equal(evidence.movements.length, 2);
  assert.equal(evidence.purchases.length, 1);
  assert.match(evidence.movements[0].text, /buyback contract to treasury/);
  assert.match(houseEvidenceMarkdown(evidence), /optimistic\.etherscan\.io\/tx\//);
  assert.match(houseEvidenceMarkdown(evidence), /1 verified purchase totaling 10,000 OVER/);
  // Global supply changes, including an unrelated burn, cannot offset a treasury distribution.
  const sold = houseRow('2026-11-21', { treasuryOver: 13_500_000, burned: 99_000_000 });
  const grade = houseGrade(base, sold);
  assert.equal(grade.state, 'alert');
  assert.match(grade.short, /outflow 8\.29%/);
  const inflow = houseGrade(base, houseRow('2026-11-21', { treasuryOver: 16_000_000 }));
  assert.equal(inflow.state, 'good');
  assert.match(inflow.short, /inflow 5\.52%/);
  assert.doesNotMatch(inflow.text, /to the market/);
});

test('house transfer coverage must match the balances and receipts at both ends', () => {
  const base = houseRow('2026-11-20'), next = houseRow('2026-11-21');
  for (const patch of [{ boughtRaw: null }, { boughtRaw: raw(20_000) }, { blocks: {} }, { startDate: '2026-11-19' }]) {
    const changed = structuredClone(next);
    Object.assign(changed.houseTransfers, patch);
    const missing = houseGrade(base, changed);
    assert.equal(missing.state, 'unknown');
    assert.equal(missing.short, missing.title + ' · no data');
  }
  for (const missing of [{houseTransfers: null}, {buybackInventory: null}]) {
    assert.equal(houseGrade({...base, ...missing}, next).state, 'unknown');
    assert.equal(houseGrade(base, {...next, ...missing}).state, 'unknown');
  }
  assert.equal(houseGrade({...base, houseTransfers: null}).state, 'unknown');
  const later = houseRow('2026-11-22', { buybackInventory: 510_000 });
  Object.assign(later.houseTransfers, {boughtRaw: raw(10_000), events: [transfer('purchase', 10_000)]});
  assert.equal(houseGrade(base, {...next, houseTransfers: null}, later).value, 0);
  later.houseTransfers.boughtRaw = '0';
  assert.equal(houseGrade(base, {...next, houseTransfers: null}, later).state, 'unknown');
});

test('dated float evidence distinguishes daily and check windows and keeps unclassified receipts out of buys', () => {
  const base = houseRow('2026-11-20', {float: 33_440_133}), prev = houseRow('2026-11-21', {float: 33_458_228});
  const last = houseRow('2026-11-22', {float: 33_451_569});
  last.houseTransfers.events = [transfer('external', 350, 'base', 1, 2140), transfer('receipt', 7, 'base', 2, 2140)];
  const e = houseStats(base, prev, last).overEvidence;
  assert.equal(e.float.length, 2);
  assert.match(e.float[0], /^Estimated free float since the previous reading, 21 Nov 2026 to 22 Nov 2026.*−6,659 OVER/);
  assert.match(e.float[1], /^Estimated free float over this check, 20 Nov 2026 to 22 Nov 2026.*\+11,436 OVER/);
  assert.match(e.summary, /0 verified purchases/);
  assert.match(e.movements[0].text, /untracked address/);
  assert.match(e.movements[1].text, /Other SafeBox receipt/);
  assert.equal(houseStats(base, {...last, float: null}).overEvidence.float.length, 0);
  assert.doesNotMatch(houseEvidenceMarkdown(e), /sale/);
});

// From definition 5 the house's OVER counts the THALES swap contracts.
function swapRow(date, change = {}) {
  const row = houseRow(date, { def: 5, swapOver: 300_000, ...change });
  row.houseOver += row.swapOver;
  return row;
}

test('OVER in the THALES swap contracts is the house’s: a top-up is internal and only payouts are outflow', () => {
  const swap = OVER.swapContracts.optimism, treasury = OVER.treasury[0];
  const base = swapRow('2026-11-20');
  const next = swapRow('2026-11-21', { treasuryOver: 14_700_000, swapOver: 580_000 });
  const topUp = { ...transfer('internal', 300_000, 'optimism', 0), from: treasury, to: swap };
  const paid = [{ ...transfer('external', 15_000, 'optimism', 1), from: swap, to: address(7) }, { ...transfer('external', 5_000, 'optimism', 2), from: swap, to: address(8) }];
  next.houseTransfers.events = [topUp, ...paid];
  const c = houseGrade(base, next);
  assert.equal(c.state, 'good');
  assert.equal(Math.round(c.value * 1e6), Math.round(-20_000 / 18_400_000 * 1e6));
  assert.match(c.text, /Estimated net house outflow was 20\.0K OVER/);
  assert.match(c.text, /treasury wallets \(−300K\)/);
  assert.match(c.text, /and the THALES swap contracts \(\+280K\)\./);
  assert.ok(c.sources.includes('swap'));
  const e = houseStats(base, next).overEvidence;
  assert.equal(e.movements.length, 1);
  assert.match(e.movements[0].text, /^Internal transfer · 300,000 OVER · Optimism · treasury to THALES swap contract$/);
  assert.equal(e.swaps.length, 2);
  assert.match(e.swaps[0].text, /^THALES swap payout · 15,000 OVER · Optimism · to 0x0000…0007$/);
  assert.equal(e.swapSummary, '2 THALES swap payouts totaling 20,000 OVER, 20 Nov 2026 to 21 Nov 2026.');
  const markdown = houseEvidenceMarkdown(e);
  assert.match(markdown, /2 THALES swap payouts totaling 20,000 OVER/);
  assert.match(markdown, /<summary>THALES swap payout receipts<\/summary>/);
  // The same address on another chain is somebody else's contract, not a swap contract.
  const elsewhere = swapRow('2026-11-21');
  elsewhere.houseTransfers.events = [{ ...transfer('external', 9_000, 'base', 3), from: swap, to: address(9) }];
  const other = houseStats(base, elsewhere).overEvidence;
  assert.equal(other.swaps.length, 0);
  assert.match(other.movements[0].text, /untracked address/);
  // A reading without the swap contracts' balance can't be graded.
  assert.equal(houseGrade(base, swapRow('2026-11-21', { swapOver: null })).state, 'unknown');
});

test('readings from before the swap contracts were counted are never compared with later ones', () => {
  const old = houseRow('2026-11-20', { float: 33_000_000 });
  // The job restarts the transfer series when the house's address list changes.
  const first = swapRow('2026-11-21', { float: 32_700_000 });
  first.houseTransfers.startDate = '2026-11-21';
  const restarted = houseStats(old, first);
  const c = check(computeChecks(restarted), 'houseOver');
  assert.equal(c.state, 'pending');
  assert.equal(c.value, undefined);
  assert.match(c.text, /^The list of addresses counted as the house changed on 21 Nov 2026, so the comparison starts again/);
  assert.match(houseGrade(first).text, /^The first complete transfer reading is dated 21 Nov 2026\./);
  // The 300K that became house OVER that day is a relabelling, not a change in float.
  assert.deepEqual(restarted.overEvidence.float, []);
  // Even without a restart the two definitions are kept apart.
  const mixed = houseGrade(old, swapRow('2026-11-21'));
  assert.equal(mixed.state, 'unknown');
  assert.equal(mixed.value, undefined);
  // From the second reading on, it grades as usual.
  const second = swapRow('2026-11-22', { float: 32_690_000, swapOver: 290_000 });
  second.houseTransfers.startDate = '2026-11-21';
  second.houseTransfers.events = [{ ...transfer('external', 10_000), from: OVER.swapContracts.optimism, to: address(5) }];
  const graded = houseStats(old, first, second);
  assert.equal(check(computeChecks(graded), 'houseOver').state, 'good');
  assert.equal(graded.overBase.t, Date.parse('2026-11-21') / 1000);
  assert.match(graded.overEvidence.float[0], /since the previous reading and over this check, 21 Nov 2026 to 22 Nov 2026.*−10,000 OVER/);
});

test('a transfer to an address Overtime controls is labelled; the grade still counts it', () => {
  const base = swapRow('2026-11-20'), mine = address(0xaa), other = address(0xbb);
  const next = swapRow('2026-11-21', { treasuryOver: 14_650_000 });
  next.houseTransfers.events = [{ ...transfer('external', 300_000, 'optimism', 0), to: mine }, { ...transfer('external', 50_000, 'optimism', 1), to: other }];
  const plain = houseGrade(base, next);
  assert.equal(plain.state, 'watch');
  assert.doesNotMatch(plain.text, /Overtime controls/);
  next.houseOwned = [{ chain: 'optimism', address: mine, how: 'owner', by: 'admin multisig' }];
  const c = houseGrade(base, next);
  assert.deepEqual([c.state, c.value], [plain.state, plain.value]);
  assert.match(c.text, /was 350K OVER \(1\.90% of starting house holdings\) from 20 Nov 2026 to 21 Nov 2026\. Of the transfers out, 300K OVER went to an address Overtime controls that isn’t counted as house OVER, so that part may not have reached the market\. House balances/);
  const e = houseStats(base, next).overEvidence;
  assert.deepEqual([e.owned, e.ownedCount], [300_000, 1]);
  assert.match(e.movements[0].text, /^Transfer to an address Overtime controls · 300,000 OVER · Optimism · 0x0000…0001 → 0x0000…00aa · owned by Overtime’s admin multisig, not counted as house OVER$/);
  assert.match(e.movements[1].text, /^Transfer to an untracked address · 50,000 OVER/);
  // The same address on another chain isn't that contract, and a label from outside the comparison doesn't apply.
  next.houseOwned = [{ chain: 'base', address: mine, how: 'owner', by: 'admin multisig' }];
  assert.equal(houseStats(base, next).overEvidence.owned, 0);
  delete next.houseOwned;
  assert.equal(houseStats({ ...base, houseOwned: [{ chain: 'optimism', address: mine, how: 'owner', by: 'treasury' }] }, next).overEvidence.owned, 0);
});

// A day of the house's money, as the job writes it: coins in [treasury wallets, pools, casino].
const money4 = (date, o = {}) => ({
  date, def: 4, walletStable: 2_000_000, bettingUsdc: 600_000, gamesUsdc: 100_000,
  eth: [250, 200, 30], btc: [0.3, 1.8, 0], ethPrice: 2000, btcPrice: 60_000, ...o
});

test('bankroll stays like for like: treasury only until 30 days of full readings exist', () => {
  const treasury = series(day(2026, 9, 1), day(2026, 11, 23), 2_000_000).map(p => ({ t: p.t, stable: p.v }));
  const s = computeStats({ treasury, readings: readingsFromHistory([money4('2026-11-23')]) });
  assert.equal(s.bankrollMode, 'treasury');
  assert.equal(s.bankrollNow, 2_000_000);
  const c = check(computeChecks(s), 'bankroll');
  assert.match(c.text, /joins this check from 23 Dec 2026/);
  assert.deepEqual(c.sources, ['treasury']);

  // Older definitions never mix in: a def-3 row a month back doesn't make a full comparison.
  const old = { date: '2026-10-23', def: 3, treasuryStable: 2_000_000, bettingUsdc: 600_000 };
  assert.equal(computeStats({ treasury, readings: readingsFromHistory([old, money4('2026-11-23')]) }).bankrollMode, 'treasury');

  const full = computeStats({ treasury, readings: readingsFromHistory([money4('2026-10-23'), money4('2026-11-23', { bettingUsdc: 470_000 })]) });
  assert.equal(full.bankrollMode, 'full');
  // 2.7M stablecoins + 480 ETH × $2,000 + 2.1 BTC × $60K = 3.786M, then 130K less.
  assert.equal(Math.round(full.change30 * 10000), Math.round((-130_000 / 3_786_000) * 10000));
  const fc = check(computeChecks(full), 'bankroll');
  assert.deepEqual(fc.sources, ['betting', 'house']);
  assert.match(fc.text, /480 ETH and 2\.10 BTC/);
  assert.match(fc.short, /^Bankroll/);
});

test('a wallet added to the bankroll is never compared with readings that lacked it', () => {
  const treasury = series(day(2026, 9, 1), day(2026, 11, 23), 2_000_000).map(p => ({ t: p.t, stable: p.v }));
  // Today's reading counts a wallet with $50,000 that the reading a month back was taken without.
  const mixed = readingsFromHistory([money4('2026-10-23'), money4('2026-11-23', { bank: 2, walletStable: 2_050_000 })]);
  assert.deepEqual(mixed.map(r => r.t), [day(2026, 11, 23)]);
  assert.equal(computeStats({ treasury, readings: mixed }).bankrollMode, 'treasury');   // not a 1.3% gain
  // Once the earlier reading is on the same list, they compare, and nothing changed.
  const filled = readingsFromHistory([money4('2026-10-23', { bank: 2, walletStable: 2_050_000 }), money4('2026-11-23', { bank: 2, walletStable: 2_050_000 })]);
  const s = computeStats({ treasury, readings: filled });
  assert.equal(s.bankrollMode, 'full');
  assert.equal(s.change30, 0);
  // The list is the latest usable reading's: a newer row whose house reading failed doesn't decide it.
  const failed = readingsFromHistory([money4('2026-11-22'), money4('2026-11-23'), { date: '2026-11-24', def: 4, bank: 2, walletStable: null }]);
  assert.equal(failed.length, 2);
});

test('bankroll counts ETH and BTC at one price: a price move is not a loss, losing coins is', () => {
  const treasury = series(day(2026, 9, 1), day(2026, 11, 23), 2_000_000).map(p => ({ t: p.t, stable: p.v }));
  const crash = readingsFromHistory([money4('2026-10-23', { ethPrice: 4000, btcPrice: 100_000 }), money4('2026-11-23', { ethPrice: 1500, btcPrice: 50_000 })]);
  assert.equal(computeStats({ treasury, readings: crash }).change30, 0);
  // 100 ETH lost from the pools at today's $2,000: −200K on 3.786M.
  const lost = readingsFromHistory([money4('2026-10-23'), money4('2026-11-23', { eth: [250, 100, 30] })]);
  const s = computeStats({ treasury, readings: lost });
  assert.equal(Math.round(s.change30 * 1000), Math.round(-200_000 / 3_786_000 * 1000));
  assert.equal(check(computeChecks(s), 'bankroll').state, 'watch');
  // A day without prices uses the last known ones.
  assert.equal(readingsFromHistory([money4('2026-11-22'), money4('2026-11-23', { ethPrice: null, btcPrice: null })]).at(-1).ethPrice, 2000);
});

test('money reconciliation: other flows are what the result minus buybacks does not explain', () => {
  const readings = readingsFromHistory([
    money4('2026-11-10'),
    money4('2026-11-20', { walletStable: 2_020_000, bettingUsdc: 590_000, eth: [250, 195, 30] })
  ]);
  const rev = series(day(2026, 11, 1), day(2026, 11, 19), 6000);
  const buy = series(day(2026, 11, 1), day(2026, 11, 19), 2000);
  const f = computeFlows(readings, rev, buy);
  assert.equal(f.ready, true);
  assert.equal(f.days, 10);
  assert.equal(f.result, 60_000);
  assert.equal(f.buys, 20_000);
  assert.equal(f.change, 0);                // +20K treasury, −10K USDC pools, −5 ETH × $2,000 in the pools
  assert.equal(f.treasuryChange, 20_000);
  assert.equal(f.poolsChange, -20_000);
  assert.equal(f.gamesChange, 0);
  assert.equal(f.other, -40_000);
});

test('voter groups: TC-NFT is the council, OVER is holders', () => {
  assert.equal(voterGroup({ symbol: 'TC-NFT', strategies: ['erc20-balance-of'] }).council, true);
  assert.equal(voterGroup({ symbol: 'OVER', strategies: ['erc20-balance-of'] }).council, false);
});

test('reconciliation intervals span skipped balance dates and add to the full window', () => {
  const start = day(2026, 11, 10), date = t => new Date(t * 1000).toISOString().slice(0, 10);
  const readings = readingsFromHistory([0, 2, 8].map((n, i) => money4(date(start + n * DAY), {
    moneyAsOf: start + n * DAY + 3600, walletStable: [1000, 700, 1500][i]
  })));
  const rev = series(start, start + 7 * DAY, 100), buy = series(start, start + 7 * DAY, 50);
  const flow = computeFlows(readings, rev, buy);
  assert.equal(flow.fromTime, start + 3600);
  assert.equal(flow.toTime, start + 8 * DAY + 3600);
  assert.deepEqual(flow.intervals.map(i => [i.to - i.from, i.expected, i.other]), [[2 * DAY, 100, -400], [6 * DAY, 300, 500]]);
  for (const field of ['change', 'expected', 'other', 'treasuryChange', 'poolsChange', 'gamesChange']) {
    assert.equal(flow[field], flow.intervals.reduce((sum, i) => sum + i[field], 0));
  }
  assert.equal(computeFlows(readings, [rev[0], ...rev.slice(0, -1)], buy).ready, false);
  assert.equal(computeFlows(readings, rev, [...buy, buy[0]]).ready, false);
});
