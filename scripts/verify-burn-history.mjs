// Offline audit of the original daily rows. Requires a clone with full history.
// Never infer a missing historical balance or replace a later intraday reading.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { supplyAccounting } from '../lib/burn-comparison.js';

const root = new URL('../', import.meta.url);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 8e6 });
const before = 'a72565a2ff4f83634371ae6b225f2e03b03a8001';
const snapshots = new Map();
for (const sha of git('log', '--format=%H', before, '--', 'data/latest.json').trim().split('\n')) {
  const { generatedAt, supply } = JSON.parse(git('show', sha + ':data/latest.json'));
  const day = new Date(generatedAt * 1000).toISOString().slice(0, 10);
  if (!snapshots.has(day)) snapshots.set(day, { sha, generatedAt, supply });
}

const original = JSON.parse(git('show', before + ':data/history.json'));
const published = await Promise.all(['history', 'browser-history'].map(async name =>
  JSON.parse(await readFile(new URL('data/' + name + '.json', root)))));
let changes = 0;
for (const row of original) {
  const { sha, generatedAt, supply } = snapshots.get(row.date);
  if (row.houseTransfers) assert.equal(generatedAt, row.houseTransfers.asOf, row.date);
  assert.equal(row.burned, Math.round(supply.burned), row.date);
  const { burned, circulating, bridgeGap } = supplyAccounting(supply.chains);
  const corrected = Math.round(burned) !== row.burned;
  if (corrected) {
    changes++;
    console.log(row.date, sha.slice(0, 8), 'burned', row.burned, '=>', Math.round(burned), 'bridge gap', bridgeGap);
  }
  for (const history of published) {
    const current = history.find(h => h.date === row.date);
    // Daily jobs can replace the last reading on its own date.
    if (row === original.at(-1) && history === published[0] && current?.houseTransfers?.asOf !== generatedAt) break;
    assert.equal(current.burned, Math.round(burned), row.date);
    assert.equal(current.circulating, Math.round(circulating), row.date);
    if (!corrected) continue;
    assert.equal(current.bridgeGap, Math.round(bridgeGap), row.date);
    if (row.float != null) {
      assert.equal(row.float, Math.round(supply.float), row.date);
      assert.equal(current.float, Math.round(supply.float + circulating - supply.circulating), row.date);
    } else assert.equal(current.float, row.float);
  }
}
console.log(`${original.length} published dates reviewed, ${changes} corrected.`);
