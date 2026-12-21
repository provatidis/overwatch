import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dashboardBurnComparison } from '../lib/burn-comparison.js';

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
