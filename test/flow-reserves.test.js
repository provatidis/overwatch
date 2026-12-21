import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collectFlowReserves, reserveAdjustment } from '../lib/flow-reserves.js';
import { HOUSE, OVER } from '../lib/config.js';

const day = 86400;
const point = n => ({ date: new Date(n * day * 1000).toISOString().slice(0, 10),
  houseTransfers: { asOf: n * day + 100, blocks: Object.fromEntries(['optimism', 'base'].map(chain => [
    chain, { number: n, hash: '0x' + n.toString(16).padStart(64, '0') }
  ])) } });
const open = point(2), close = point(9);
const flow = { from: 2 * day, to: 9 * day, fromTime: 2 * day + 100, toTime: 9 * day + 100, other: -100158 };
async function rpc(chain, method, params) {
  if (method === 'eth_getBlockByNumber') return point(Number(params[0])).houseTransfers.blocks[chain];
  const [{ to, data }, tag] = params;
  assert.equal(to, HOUSE.tokens[chain].stable.USDC[0]);
  assert.equal(data, '0x70a08231' + OVER.buybackContracts[chain].slice(2).padStart(64, '0'));
  const raw = chain === 'base' ? 3067596 : Number(tag) === 2 ? 10644332930 : 36044332930;
  return '0x' + raw.toString(16).padStart(64, '0');
}

test('USDC awaiting execution explains part of the residual at two verified endpoints', async () => {
  const result = await collectFlowReserves(open, close, rpc);
  assert.deepEqual(reserveAdjustment(flow, result), { change: 25400, difference: -74758 });
  assert.equal(reserveAdjustment({ ...flow, toTime: flow.toTime + 1 }, result), null);
  assert.equal(reserveAdjustment(flow, null), null);
  delete result.from.chains.base;
  assert.equal(reserveAdjustment(flow, result), null);
});

test('missing pins, changed hashes and failed USDC reads leave the supplement unavailable', async () => {
  await assert.rejects(collectFlowReserves({}, close, rpc), /checkpoint/);
  const changed = structuredClone(open);
  changed.houseTransfers.blocks.optimism.hash = close.houseTransfers.blocks.optimism.hash;
  await assert.rejects(collectFlowReserves(changed, close, rpc), /mismatched block/);
  await assert.rejects(collectFlowReserves(open, close, (c, m, p) => c === 'base' && m === 'eth_call' ? '0x' : rpc(c, m, p)), /invalid USDC/);
});
