import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboardBurnComparison, supplyAccounting } from '../lib/burn-comparison.js';

function balances() {
  // 25 Nov 2026 11:02 UTC. A later reading replaced this intraday snapshot.
  return {
    ethereum: { total: 69420000, locked: 38373190.537261, dead: 16286937.867638 },
    optimism: { total: 26201933.418749, locked: 0, dead: 0 },
    arbitrum: { total: 4742603.177434, locked: 0, dead: 0 },
    base: { total: 7427627.93166, locked: 0, dead: 0 }
  };
}

test('a 1,026 OVER bridge gap is distinct from verified burns and Overtime inventory', () => {
  const chains = balances(), s = supplyAccounting(chains);
  assert.equal(s.bridgeGap, 1026.009418);
  assert.equal(s.burned, 16286937.867638);
  assert.equal(s.circulating + s.burned, 69420000);
  const reading = snapshot(200000);
  Object.assign(reading.supply, s);
  assert.equal(dashboardBurnComparison(reading).burned, s.burned + 200000);
  chains.base.total += 2000;
  assert.deepEqual(supplyAccounting(chains), { ...s, bridgeGap: -973.990582 });
  chains.base.dead = 200;
  assert.equal(supplyAccounting(chains).burned, s.burned + 200);
});

test('missing balances, changed issuance and excessive discrepancies fail closed', () => {
  for (const change of [
    c => { delete c.base; }, c => { c.base.dead = null; }, c => { c.base.total = NaN; },
    c => { c.ethereum.total--; }, c => { c.ethereum.locked += 1e6; }, c => { c.base.dead = c.base.total + 1; }
  ]) {
    const c = balances();
    change(c);
    assert.throws(() => supplyAccounting(c));
  }
});

const generatedAt = 1797839522;
function snapshot(inventory = 199287.708804) {
  return {
    generatedAt,
    sources: {
      supply: { ok: true, asOf: generatedAt },
      buybackInventory: { ok: true, asOf: generatedAt }
    },
    supply: { max: 69420000, circulating: 52683062.13236, burned: 16736937.86764, buybackInventory: inventory }
  };
}

test('adds inventory to burned supply and subtracts it from circulating supply', () => {
  const reading = snapshot();
  const result = dashboardBurnComparison(reading);
  assert.equal(result.burned.toFixed(2), '16936225.58');
  assert.equal(result.remaining.toFixed(2), '52483774.42');
  assert.equal(result.burned + result.remaining, reading.supply.max);
  assert.equal(reading.supply.burned, 16736937.86764);
});

test('a verified empty buyback balance leaves both supplies unchanged', () => {
  const reading = snapshot(0);
  assert.deepEqual(dashboardBurnComparison(reading), { burned: reading.supply.burned, remaining: reading.supply.circulating });
});

test('requires both balances to be fresh in the same snapshot', () => {
  for (const name of ['supply', 'buybackInventory']) {
    for (const source of [undefined, { ok: false, asOf: generatedAt }, { ok: true, asOf: generatedAt - 1 }]) {
      const reading = snapshot();
      reading.sources[name] = source;
      assert.equal(dashboardBurnComparison(reading), null);
    }
  }
});

test('withholds the calculation for missing or inconsistent balances', () => {
  assert.equal(dashboardBurnComparison(null), null);
  for (const changes of [{ buybackInventory: null }, { buybackInventory: -1 }, { buybackInventory: 60e6 }, { burned: NaN }, { circulating: 0 }]) {
    const reading = snapshot();
    Object.assign(reading.supply, changes);
    assert.equal(dashboardBurnComparison(reading), null);
  }
});
