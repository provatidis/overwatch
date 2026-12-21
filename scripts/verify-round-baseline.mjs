// Reproduce the initial 133 closed UTC dates without running the daily job.
// Optimism is checked in full against events. Base is checked against contract
// state at both boundaries. This does not claim full Base event coverage.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { OVER } from '../lib/config.js';
import { BUYBACK_TOPIC, readLogs } from '../lib/house-transfers.js';
import { splitExecutions } from '../lib/round-spend.js';
import { roundDates } from '../lib/rounds.js';
import { roundRpc } from './rounds.mjs';

const day = 86400;
const start = Date.UTC(2026, 7, 10) / 1000, end = Date.UTC(2026, 11, 21) / 1000;
const first = 155360612, after = 161106212;
const hex = n => '0x' + n.toString(16);
const implementationSlot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const implementation = '0xc6aa8963179fb1f6a9276919e75afdafdfe80afa';

export async function verifyBaselineBlocks(rpc) {
  async function check(chain, number, t) {
    const header = async n => {
      const h = await rpc(chain, 'eth_getBlockByNumber', [hex(n), false]);
      assert.equal(Number(h.number), n);
      return Number(h.timestamp);
    };
    assert.ok(await header(number - 1) < t && await header(number) >= t, chain + ' UTC boundary');
    if (chain !== 'base') return;
    const tag = hex(number - 1), to = OVER.buybackContracts.base;
    const proxy = await rpc(chain, 'eth_getStorageAt', [to, implementationSlot, tag]);
    assert.equal(proxy.toLowerCase(), '0x' + implementation.slice(2).padStart(64, '0'));
    const last = await rpc(chain, 'eth_call', [{ to, data: '0x3dd788a1' }, tag]); // lastBuyback()
    assert.equal(last, '0x' + '0'.repeat(64), 'Base state does not establish a zero execution timestamp');
  }
  await check('base', 49765327, start);
  await check('base', 73104122, end);
  await check('optimism', first, start);
  await check('optimism', after, end);
}

export async function baseline(rpc) {
  await verifyBaselineBlocks(rpc);
  const logs = await readLogs('optimism', rpc, {
    address: OVER.buybackContracts.optimism, topics: [BUYBACK_TOPIC]
  }, first, after - 1);
  const byDay = new Map(), stamp = event => Number(event.blockTimestamp);
  for (const log of logs) {
    // All blocks in this historical OP interval had a two-second cadence.
    // Require actual log timestamps and cross-check each against its block.
    assert.equal(stamp(log), start + 1 + (Number(log.blockNumber) - first) * 2);
    const date = Math.floor(stamp(log) / day) * day;
    if (!byDay.has(date)) byDay.set(date, []);
    byDay.get(date).push(log);
  }
  assert.equal(logs.length, 1539, 'Incomplete Optimism baseline');
  const results = {};
  for (let t = start; t < end; t += day) {
    const monday = (t - start) % (7 * day) === 0;
    const cutoff = monday ? t + (roundDates(134).start % day) : t;
    const list = byDay.get(t);
    assert.ok(list?.length, 'Missing Optimism day ' + t);
    const optimism = splitExecutions('optimism', list, e => stamp(e) < cutoff);
    results[t] = { cutoff, optimism, base: [0, 0], baseSource: 'lastBuyback' };
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { receipts } = JSON.parse(await readFile(new URL('../data/rounds.json', import.meta.url)));
  const rows = await baseline(roundRpc());
  let checked = 0;
  for (const [t, entry] of Object.entries(receipts)) {
    if (!rows[t]) continue;
    const { cutoff, optimism, base } = entry;
    assert.deepEqual({ cutoff, optimism, base }, { cutoff: rows[t].cutoff, optimism: rows[t].optimism, base: rows[t].base }, t);
    checked++;
  }
  console.log(`Verified ${checked} retained baseline dates against 1,539 Optimism events and Base contract state.`);
}
