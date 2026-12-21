import test from 'node:test';
import assert from 'node:assert/strict';
import { OVER } from '../lib/config.js';
import { BUYBACK_TOPIC } from '../lib/house-transfers.js';
import { collectRoundSpend } from '../lib/round-spend.js';

const DAY = 86_400, WEEK = 7 * DAY;
const monday = Date.UTC(2026, 11, 7) / 1000, hour = 15 * 3600 + 8 * 60;
const first = monday + hour, middle = first + WEEK, last = middle + WEEK;
const chains = ['optimism', 'base'];
const hex = n => '0x' + n.toString(16);
const word = n => BigInt(n).toString(16).padStart(64, '0');

function fixture({ noBase = false } = {}) {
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
    if (d % 7 !== 0) continue;
    breakdown.push([time, { 'OP Mainnet': { Overtime: opDay }, Base: { Overtime: baseDay }, Arbitrum: { Overtime: 0 } }]);
    function purchase(chain, time, usd, offset = 0) {
      const n = firstNumber(chain, time) + offset;
      logs[chain].push({
        address: OVER.buybackContracts[chain], topics: [BUYBACK_TOPIC], blockNumber: hex(n),
        transactionHash: '0x' + word(n), logIndex: '0x0',
        data: '0x' + word(Math.round(usd * 1e6)) + word(12345678901234567n)
      });
    }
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
    assert.equal(Math.floor((timestamp(chain, start) - monday) / DAY) % 7, 0);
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
  assert.match(revised.errors.join(' '), /disagrees/);
  assert.equal(revised.cache[last], undefined);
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
    assert.ok(result.errors.length);
  }
});
