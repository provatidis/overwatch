import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ADDR, DAY, T0, makeWorld, runDay, tempDir } from './fake-world.js';

const today = Math.floor(T0 / DAY) * DAY;
const titles = w => w.issues.map(i => i.title);
const check = (result, id) => result.next.checks.find(c => c.id === id);

async function useLegacySnapshot(dir) {
  const file = join(dir, 'latest.json');
  const saved = JSON.parse(await readFile(file, 'utf8'));
  delete saved.alertBaselines;
  await writeFile(file, JSON.stringify(saved));
}

test('a pause after a missing day alerts once and a later recovery closes the issue across another gap', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  await runDay(w, dir);
  await useLegacySnapshot(dir);
  w.buyback = t => t === today - 16 * DAY ? null : 2300;
  for (const day of [1, 2]) {
    const gap = await runDay(w, dir, day);
    assert.ok(check(gap, 'rate').stale);
    assert.deepEqual(gap.next.alertBaselines.rate, { state: 'good', value: 1 });
    assert.equal(w.issues.length, 0);
  }
  w.buyback = t => t >= today ? 0 : 2300;
  await runDay(w, dir, 3);
  await runDay(w, dir, 3);
  assert.deepEqual(titles(w), ['[OVER watch] Buyback rate: Healthy → Alert']);
  w.fail.add('buybacks');
  await runDay(w, dir, 4);
  assert.equal(w.issues[0].state, 'open');
  w.fail.clear();
  w.buyback = () => 2300;
  await runDay(w, dir, 5);
  assert.equal(w.issues[0].state, 'closed');
  assert.equal(w.issues.length, 1);
});

test('a stale revenue feed preserves cover while an independent buyback rate can still alert', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  await runDay(w, dir);
  w.fail.add('revenue-empty');
  w.buyback = t => t >= today - 6 * DAY ? 1500 : 2300;
  const gap = await runDay(w, dir, 1);
  assert.ok(check(gap, 'cover').stale);
  assert.deepEqual(titles(w), ['[OVER watch] Buyback rate: Healthy → Watch']);
  w.fail.clear();
  w.revenuePerDay = 1500;
  await runDay(w, dir, 2);
  assert.equal(w.issues.at(-1).title, '[OVER watch] Buyback cover: Healthy → Alert');
  assert.equal(w.issues.length, 2);
});

test('a raise compares the last verified ratio across stale and ungraded reads, without duplicates', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  await runDay(w, dir);
  w.fail.add('buybacks');
  await runDay(w, dir, 1);
  w.fail.clear();
  w.buyback = t => t >= today - 5 * DAY ? 3500 : 2300;
  await runDay(w, dir, 2);
  assert.deepEqual(titles(w), ['[OVER watch] Buyback rate up']);
  w.buyback = t => t >= today - 4 * DAY ? 3500 : 0;
  const gap = await runDay(w, dir, 3);
  assert.equal(check(gap, 'rate').state, 'unknown');
  assert.equal(check(gap, 'rate').stale, false);
  w.buyback = t => t >= today - 3 * DAY ? 3500 : 2300;
  await runDay(w, dir, 4);
  assert.deepEqual(titles(w), ['[OVER watch] Buyback rate up']);
});

test('an initial buyback outage supplies no numeric baseline for a rate increase', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  w.fail.add('buybacks');
  await runDay(w, dir);
  w.fail.clear();
  w.buyback = t => t >= today - 6 * DAY ? 3500 : 2300;
  await runDay(w, dir, 1);
  assert.equal(w.issues.length, 0);
});

test('a legacy outage preserves the house grade and cannot duplicate an existing rate alert', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  await runDay(w, dir);
  w.wallets.ethereum[ADDR.SAFE] -= 1_500_000;
  w.buyback = t => t >= today - 6 * DAY ? 0 : 2300;
  await runDay(w, dir, 1);
  assert.equal(w.issues.length, 2);
  w.fail.add('buybacks');
  w.fail.add('logs-base');
  const down = await runDay(w, dir, 2);
  assert.equal(down.next.houseAlertBaseline, 'alert');
  await useLegacySnapshot(dir);
  w.fail.clear();
  const recovered = await runDay(w, dir, 3);
  assert.equal(recovered.next.alertBaselines.houseOver.state, 'alert');
  assert.equal(recovered.next.houseAlertBaseline, 'alert');
  assert.equal(w.issues.length, 2);
});
