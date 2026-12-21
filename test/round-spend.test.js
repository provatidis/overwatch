import test from 'node:test';
import assert from 'node:assert/strict';
import { OVER } from '../lib/config.js';
import { BUYBACK_TOPIC } from '../lib/house-transfers.js';
import { collectReceiptDays, collectRoundSpend, roundReceiptSpend } from '../lib/round-spend.js';

const DAY = 86_400, WEEK = 7 * DAY;
const monday = Date.UTC(2026, 11, 7) / 1000, hour = 15 * 3600 + 8 * 60 + 31;
const first = monday + hour, middle = first + WEEK, last = middle + WEEK;
const chains = ['optimism', 'base'];
const hex = n => '0x' + n.toString(16);
const word = n => BigInt(n).toString(16).padStart(64, '0');

test('full-day receipts on both chains preserve a Friday difference and the partial Monday boundaries', async () => {
  const f = fixture({ wholeDays: true });
  const inputs = { ...f, rounds: f.rounds.slice(0, 1), maxDays: Infinity };
  const buybacks = new Map(f.buybacks), friday = monday + 4 * DAY;
  const checked = await collectReceiptDays(inputs);
  assert.deepEqual(checked.errors, []);
  assert.equal(Object.keys(checked.receipts).length, 8);
  assert.deepEqual(checked.receipts[friday].base, [0, 17e6]);
  const firstRound = roundReceiptSpend(f.rounds[0], checked.receipts, buybacks, f.asOf);
  assert.equal(firstRound.usd, 1964.000001);
  assert.deepEqual(firstRound.differences, [{ day: friday, feedUsd: 300, chainUsd: 267 }]);
  assert.equal(firstRound.checkedDays, 8);
  buybacks.set(friday, 267);
  assert.deepEqual(roundReceiptSpend(f.rounds[0], checked.receipts, buybacks, f.asOf).differences, []);
  const earlier = roundReceiptSpend(f.rounds[0], checked.receipts, buybacks, middle);
  assert.equal(earlier.usd, null);
  assert.equal(earlier.checkedDays, 7);
  f.requests.length = 0;
  await collectReceiptDays({ ...inputs, receipts: checked.receipts });
  assert.equal(f.requests.length, 0, 'unchanged dispute waits a week');
  const retried = await collectReceiptDays({ ...inputs, receipts: checked.receipts, asOf: f.asOf + WEEK });
  assert.equal(retried.receipts[friday].checkedAt, f.asOf + WEEK);
  assert.ok(f.requests.some(x => x.chain === 'base'));
});

test('historical Base state is limited to zero spend in the documented period and gives way to event reads', async () => {
  const f = fixture({ wholeDays: true, noBase: true });
  const checked = await collectReceiptDays({ ...f, maxDays: Infinity });
  const receipts = checked.receipts, buys = new Map(f.buybacks);
  const read = round => roundReceiptSpend(round, receipts, buys, f.asOf);
  receipts[monday].baseSource = 'lastBuyback';
  assert.equal(read(f.rounds[0]).stateDays, 1);
  receipts[last - hour].baseSource = 'lastBuyback';
  assert.equal(read(f.rounds[1]).usd, null, '21 December is outside the baseline');
  delete receipts[last - hour].baseSource;
  const friday = monday + 4 * DAY;
  receipts[friday].baseSource = 'lastBuyback';
  assert.equal(read(f.rounds[0]).usd, null, 'nonzero Base amounts require execution logs');
  receipts[friday].base = [0, 0];
  assert.equal(read(f.rounds[0]).stateDays, 2);
  const fresh = await collectReceiptDays({ ...f, receipts, asOf: f.asOf + DAY });
  assert.equal(fresh.receipts[monday].baseSource, undefined);
  assert.equal(fresh.receipts[friday].baseSource, 'lastBuyback', 'disputed days still wait a week');
});

test('receipt collection resumes from individual days, withholds failed chain reads and respects its budget', async () => {
  const f = fixture({ wholeDays: true, noBase: true });
  const limited = await collectReceiptDays({ ...f, maxDays: 2 });
  assert.deepEqual(Object.keys(limited.receipts).map(Number), [monday + 13 * DAY, monday + 14 * DAY]);
  assert.ok(f.requests.some(x => x.chain === 'base'), 'a feed zero still gets checked');
  const failBase = (chain, method, params) => {
    if (chain === 'base' && method === 'eth_getLogs') throw new Error('RPC unavailable');
    return f.rpc(chain, method, params);
  };
  const failed = await collectReceiptDays({ ...f, maxDays: 1, rpc: failBase, receipts: limited.receipts });
  assert.deepEqual(failed.receipts, limited.receipts);
  assert.match(failed.errors[0], /RPC unavailable/);
  const saved = [];
  await assert.rejects(collectReceiptDays({ ...f, receipts: failed.receipts, onDay: days => {
    saved.push(days);
    throw new Error('interrupted after write');
  } }), /interrupted/);
  assert.equal(Object.keys(saved[0]).length, 3);
  f.requests.length = 0;
  const stopped = await collectReceiptDays({ ...f, receipts: saved[0], deadline: Date.now() - 1 });
  assert.equal(f.requests.length, 0);
  assert.deepEqual(stopped.receipts, saved[0]);
});

function fixture({ noBase = false, wholeDays = false } = {}) {
  const asOf = monday + 16 * DAY, genesis = monday - DAY;
  // Base changes cadence partway through this history. A cadence guess cannot
  // decide which side of a cutoff a purchase belongs to.
  function timestamp(chain, n) {
    if (chain === 'optimism') return genesis + n * 2;
    const change = 9 * DAY * 5;
    return n < change ? genesis + Math.floor(n / 5) : genesis + 9 * DAY + Math.floor((n - change) / 2);
  }
  function firstNumber(chain, time) {
    const dt = time - genesis;
    if (chain === 'optimism') return Math.ceil(dt / 2);
    return dt < 9 * DAY ? dt * 5 : 9 * DAY * 5 + (dt - 9 * DAY) * 2;
  }
  const blocks = {}, logs = { optimism: [], base: [] }, requests = [];
  for (const chain of chains) blocks[chain] = { timestamp: asOf, number: firstNumber(chain, asOf) };
  const buybacks = [], breakdown = [];
  for (let d = 0; d < 15; d++) {
    const time = monday + DAY * d, opDay = 165 + d, baseDay = noBase ? 0 : 25.000001;
    buybacks.push([time, d % 7 === 0 ? opDay + baseDay : 300]);
    function purchase(chain, time, usd, offset = 0) {
      const n = firstNumber(chain, time) + offset;
      logs[chain].push({
        address: OVER.buybackContracts[chain], topics: [BUYBACK_TOPIC], blockNumber: hex(n),
        transactionHash: '0x' + word(n), logIndex: '0x0',
        data: '0x' + word(Math.round(usd * 1e6)) + word(12345678901234567n)
      });
    }
    if (d % 7 !== 0) {
      if (wholeDays) {
        purchase('optimism', time, 250);
        purchase('base', time + 2, d === 4 ? 17 : 50);
      }
      continue;
    }
    breakdown.push([time, { 'OP Mainnet': { Overtime: opDay }, Base: { Overtime: baseDay }, Arbitrum: { Overtime: 0 } }]);
    purchase('optimism', time, 100 + d);
    purchase('optimism', time + hour, 65);
    if (!noBase) {
      purchase('base', time + hour - 1, 0.000001);
      purchase('base', time + hour, 10);
      purchase('base', time + hour, 15, 1); // same second, different block
    }
  }
  async function rpc(chain, method, params) {
    requests.push({ chain, method, params });
    if (method === 'eth_getBlockByNumber') {
      const n = Number(BigInt(params[0]));
      return { number: hex(n), timestamp: hex(timestamp(chain, n)) };
    }
    assert.equal(method, 'eth_getLogs');
    const { address, topics, fromBlock, toBlock } = params[0];
    assert.equal(address, OVER.buybackContracts[chain]);
    assert.deepEqual(topics, [BUYBACK_TOPIC]);
    const start = Number(BigInt(fromBlock)), end = Number(BigInt(toBlock));
    if (!wholeDays) assert.equal(Math.floor((timestamp(chain, start) - monday) / DAY) % 7, 0);
    assert.ok(timestamp(chain, end) - timestamp(chain, start) < DAY);
    return logs[chain].filter(log => Number(log.blockNumber) >= start && Number(log.blockNumber) <= end);
  }
  return { rounds: [{ start: first, end: middle }, { start: middle, end: last }], buybacks, asOf, blocks, rpc, breakdown, requests, logs };
}

test('spend includes the opening cutoff, excludes the closing one and reconciles each boundary UTC day', async () => {
  const f = fixture();
  const result = await collectRoundSpend(f);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.spend.map(s => s.usd), [1997.000001, 2004.000001]);
  assert.equal(Object.keys(result.cache).length, 3);
  assert.deepEqual(result.cache[middle].base, [1, 25_000_000]);
  const scans = f.requests.filter(x => x.method === 'eth_getLogs');
  assert.equal(scans.filter(x => x.chain === 'optimism').length, 3);
  assert.ok(scans.some(x => x.chain === 'base'));
});

test('an explicitly reconciled zero-chain breakdown saves RPC; missing or inconsistent breakdown reads both chains', async () => {
  const f = fixture({ noBase: true });
  let r = await collectRoundSpend(f);
  assert.deepEqual(r.errors, []);
  assert.ok(f.requests.every(x => x.chain === 'optimism'));
  f.requests.length = 0;
  f.breakdown[0][1].Base.Overtime = 1;
  f.breakdown[1][1].Arbitrum.Overtime = 1;
  delete f.breakdown[2][1].Base;
  r = await collectRoundSpend(f);
  assert.deepEqual(r.errors, []);
  assert.ok(f.requests.some(x => x.chain === 'base'));
});

test('reuses verified boundary splits, retains prior verified dates, and detects an upstream revision', async () => {
  const f = fixture(), prior = await collectRoundSpend(f);
  f.requests.length = 0;
  const latest = await collectRoundSpend({ ...f, rounds: f.rounds.slice(1), cache: prior.cache });
  assert.deepEqual(latest.spend, prior.spend.slice(1));
  assert.deepEqual(latest.cache, prior.cache);
  assert.equal(f.requests.length, 0);
  f.buybacks[14][1] += 1;
  const revised = await collectRoundSpend({ ...f, cache: prior.cache });
  assert.equal(revised.spend[0].usd, prior.spend[0].usd);
  assert.equal(revised.spend[1].usd, null);
  assert.deepEqual(revised.disagreements, [{ cutoff: last, feedUsd: 205.000001, chainUsd: 204.000001 }]);
  assert.deepEqual(revised.cache[last].disagrees, { feedMicros: 205000001, checkedAt: f.asOf });
  assert.deepEqual(revised.cache[last].base, prior.cache[last].base);
  f.requests.length = 0;
  const waiting = await collectRoundSpend({ ...f, cache: revised.cache, asOf: f.asOf + DAY });
  assert.deepEqual(waiting.disagreements, revised.disagreements);
  assert.equal(f.requests.length, 0);
  const retry = await collectRoundSpend({ ...f, cache: revised.cache, asOf: f.asOf + WEEK });
  assert.ok(f.requests.length);
  assert.equal(retry.cache[last].disagrees.checkedAt, f.asOf + WEEK);
  f.buybacks[14][1] -= 1;
  const corrected = await collectRoundSpend({ ...f, cache: revised.cache });
  assert.deepEqual(corrected.disagreements, []);
  assert.deepEqual(corrected.spend, prior.spend);
  assert.deepEqual(corrected.cache, prior.cache);
});

test('an unfinished UTC day or a missing inner day cannot produce a round spend', async () => {
  const f = fixture();
  const pending = await collectRoundSpend({ ...f, asOf: last + 1 });
  assert.notEqual(pending.spend[0].usd, null);
  assert.equal(pending.spend[1].usd, null);
  assert.match(pending.errors.join(' '), /Incomplete buyback day/);
  f.buybacks.splice(1, 1);
  const missing = await collectRoundSpend(f);
  assert.equal(missing.spend[0].usd, null);
  assert.notEqual(missing.spend[1].usd, null);
  assert.match(missing.errors.join(' '), /Missing or duplicate/);
});

test('cache-only callers can publish verified rounds and leave a missing or invalid cutoff pending', async () => {
  const f = fixture();
  const { spend, cache } = await collectRoundSpend(f);
  const args = { rounds: f.rounds, buybacks: f.buybacks, asOf: f.asOf, cache };
  assert.deepEqual((await collectRoundSpend(args)).spend, spend);
  for (const entry of [undefined, { version: 1, optimism: [-1, 0], base: [0, 0] }]) {
    const partial = await collectRoundSpend({ ...args, cache: { ...cache, [last]: entry } });
    assert.deepEqual(partial.spend[0], spend[0]);
    assert.equal(partial.spend[1].usd, null);
    assert.deepEqual(partial.errors, [`No verified buyback split at ${last}`]);
  }
});

test('missing logs, repeated logs, malformed spent amounts and an unfinalized closing day fail closed', async () => {
  for (const breakDay of [
    f => f.logs.optimism.pop(),
    f => f.logs.optimism.push(f.logs.optimism.at(-1)),
    f => { f.logs.optimism.at(-1).data = '0x1234'; },
    f => { f.blocks.optimism.timestamp = last + 30; }
  ]) {
    const f = fixture();
    breakDay(f);
    const result = await collectRoundSpend(f);
    assert.equal(result.spend[1].usd, null);
    assert.ok(result.errors.length || result.disagreements.length);
  }
});

test('round once at the feed precision and allocate exact execution amounts on both sides', async () => {
  for (const [extra, dollars] of [[499999, 172], [500000, 173], [999999, 173]]) {
    const f = fixture({ noBase: true });
    const after = f.logs.optimism[3];
    after.data = '0x' + word(65_000_000 + extra) + word(1);
    f.buybacks[7][1] = dollars;
    f.breakdown[1][1]['OP Mainnet'].Overtime = dollars;
    const r = await collectRoundSpend(f);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.disagreements, []);
    assert.deepEqual(r.cache[middle].optimism, [107_000_000, 65_000_000 + extra]);
    assert.deepEqual(r.spend.map(s => s.usd), [1972, 1979 + extra / 1e6]);
    const replay = await collectRoundSpend({ ...f, rpc: undefined, cache: r.cache });
    assert.deepEqual(replay.spend, r.spend);
  }
});

test('a whole dollar beyond the receipts is a disagreement, including a third-chain total', async () => {
  const f = fixture({ noBase: true });
  f.buybacks[7][1]++;
  f.breakdown[1][1].Arbitrum.Overtime = 1;
  const r = await collectRoundSpend(f);
  assert.deepEqual(r.disagreements, [{ cutoff: middle, chainUsd: 172, feedUsd: 173 }]);
  assert.deepEqual(r.spend.map(s => s.usd), [null, null]);
  assert.ok(f.requests.some(r => r.chain === 'base' && r.method === 'eth_getLogs'));
  assert.ok(r.cache[middle].disagrees);
  const replay = await collectRoundSpend({ ...f, rpc: undefined, breakdown: [], cache: r.cache });
  assert.deepEqual(replay.disagreements, r.disagreements);
  assert.deepEqual(replay.spend, r.spend);
});

test('a per-chain disagreement survives cache-only replay even when the aggregate matches', async () => {
  const f = fixture();
  f.breakdown[1][1]['OP Mainnet'].Overtime -= 10;
  f.breakdown[1][1].Base.Overtime += 10;
  const r = await collectRoundSpend(f);
  assert.equal(r.disagreements[0].feedUsd, r.disagreements[0].chainUsd);
  const replay = await collectRoundSpend({ ...f, rpc: undefined, cache: r.cache, breakdown: [] });
  assert.deepEqual(replay.spend.map(s => s.usd), [null, null]);
  assert.deepEqual(replay.errors, []);
  const due = { ...f, asOf: f.asOf + WEEK, cache: r.cache };
  const missing = await collectRoundSpend({ ...due, breakdown: [] });
  assert.deepEqual(missing.disagreements, r.disagreements);
  assert.match(missing.errors.join(' '), /Missing chain breakdown/);
  const resolved = await collectRoundSpend({ ...due, breakdown: fixture().breakdown });
  assert.deepEqual(resolved.disagreements, []);
  assert.ok(resolved.spend.every(s => s.usd > 0));
});

test('temporary errors on an old date preserve the newest week and retry only the missing cutoff', async () => {
  const f = fixture({ noBase: true });
  const rpc = (chain, method, params) => {
    if (method === 'eth_getLogs' && Number(params[0].fromBlock) === DAY / 2) throw new Error('RPC offline');
    return f.rpc(chain, method, params);
  };
  const checkpoints = [];
  const r = await collectRoundSpend({ ...f, rpc, onBoundary: cache => checkpoints.push(Object.keys(cache).map(Number)) });
  assert.deepEqual(checkpoints, [[last], [middle, last]]);
  assert.deepEqual(r.spend.map(s => s.usd), [null, 1979]);
  assert.match(r.errors.join(' '), /RPC offline/);
  assert.deepEqual(r.disagreements, []);
  f.requests.length = 0;
  const retry = await collectRoundSpend({ ...f, cache: r.cache });
  assert.equal(f.requests.filter(x => x.method === 'eth_getLogs').length, 1);
  assert.deepEqual(retry.spend.map(s => s.usd), [1972, 1979]);
});
