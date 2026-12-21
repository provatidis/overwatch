// Scenario tests: the real snapshot job, run day by day against the fake world.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { browserHistory } from '../lib/browser-history.js';
import { OVER } from '../lib/config.js';
import { computeFlows, readingsFromHistory, snapshotDays } from '../lib/metrics.js';
import { makeWorld, runDay, tempDir, DAY, T0, ADDR } from './fake-world.js';

const latest = async dir => JSON.parse(await readFile(path.join(dir, 'latest.json'), 'utf8'));
const check = (r, id) => r.next.checks.find(c => c.id === id);
const titles = w => w.issues.map(i => i.title);

test('a normal first run publishes everything and alerts nothing', async () => {
  const w = makeWorld(), dir = await tempDir();
  const r = await runDay(w, dir);
  assert.equal(r.ok, true);
  assert.deepEqual(r.next.errors, []);
  assert.ok(Object.values(r.next.sources).every(s => s.ok));
  assert.equal(Math.round(r.next.supply.circulating), 53_933_062);
  // The house's OVER: treasury wallets, plus every round's OVER pool (current 745K, default 3 × 10K)
  // and its share of open OVER bets (3 × (1,500 − 400)), plus 10K in a casino game on each L2.
  assert.equal(Math.round(r.next.supply.house), 15_654_317 + 778_300 + 30_000);
  assert.equal(r.next.supply.gamesOver, 30_000);
  assert.equal(Math.round(r.next.supply.float), 53_933_062 - 16_462_617);
  assert.equal(r.next.pools.total, 503_000);
  assert.deepEqual(r.next.betting.usdc, {
    idle: 653_000, defaultPools: 150_000, onBets: 3_300, held: 4_500, stakes: 1_200, openBets: 6, total: 656_300,
    chains: {
      optimism: { idle: 223_000, defaultPool: 50_000, onBets: 1_100, openBets: 2 },
      arbitrum: { idle: 236_000, defaultPool: 50_000, onBets: 1_100, openBets: 2 },
      base: { idle: 194_000, defaultPool: 50_000, onBets: 1_100, openBets: 2 }
    }
  });
  assert.equal(r.history.at(-1).bettingUsdc, 656_300);
  assert.equal(r.history.at(-1).def, 6);
  assert.equal(r.history.at(-1).houseOver, 16_462_617);
  assert.equal(r.history.at(-1).swapOver, 0);
  assert.equal(r.stats.lastT, Math.floor(T0 / DAY) * DAY - DAY); // today is left out
  assert.equal(w.issues.length, 0);
});

test('an empty but successful revenue reply keeps the last good series', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  const before = (await latest(dir)).revenue.length;
  w.fail.add('revenue-empty');
  const r = await runDay(w, dir, 1);
  assert.equal(r.next.sources.revenue.ok, false);
  assert.equal(r.next.revenue.length, before);
  assert.ok(r.next.errors.some(e => e.startsWith('house result')));
});

test('a carried feed cannot turn yesterday’s unfinished row into a full day at midnight', async () => {
  const w = makeWorld({ defaultBets: 1 }), dir = await tempDir();
  await runDay(w, dir, 0);
  const fetch = w.fetch;
  w.fetch = async (url, opts) => {
    const response = await fetch(url, opts);
    if (!String(url).includes('dataType=dailyRevenue')) return response;
    const feed = await response.json();
    feed.totalDataChart.at(-1)[1] = -99_400;
    return Response.json(feed);
  };
  const saved = await runDay(w, dir, 6);
  w.fetch = fetch;
  const partial = Math.floor((T0 + 6 * DAY) / DAY) * DAY;
  assert.deepEqual(saved.next.revenue.at(-1), [partial, -99_400]);
  // The consumer gets the same series and filters as the collector.
  const browserFlows = async () => {
    const d = await latest(dir);
    const rows = JSON.parse(await readFile(path.join(dir, 'browser-history.json'), 'utf8'));
    return computeFlows(readingsFromHistory(rows),
      snapshotDays(d.revenue, d.sources.revenue, d.generatedAt),
      snapshotDays(d.buybacks, d.sources.buybacks, d.generatedAt));
  };
  w.fail.add('revenue-empty');
  const failed = await runDay(w, dir, 7);
  assert.equal(failed.stats.lastT, partial - DAY);
  assert.equal(failed.stats.rateT, partial);
  assert.equal(failed.stats.rev7, 42_000);
  assert.equal(failed.flows.ready, false);
  assert.equal(failed.flows.missing, true);
  assert.equal(failed.next.flowReserves, null);
  assert.deepEqual(await browserFlows(), failed.flows);

  w.fail.clear();
  const recovered = await runDay(w, dir, 7);
  assert.equal(recovered.stats.lastT, partial);
  assert.equal(recovered.flows.result, 42_000);
  assert.equal(recovered.flows.ready, true);
  assert.deepEqual(await browserFlows(), recovered.flows);

  w.fail.add('buybacks');
  const buysDown = await runDay(w, dir, 8);
  assert.equal(buysDown.stats.lastT, partial + DAY);
  assert.equal(buysDown.stats.rateT, partial);
  assert.equal(check(buysDown, 'rate').stale, true);
  assert.equal(buysDown.stats.buy7, undefined);
  assert.equal(buysDown.flows.missing, true);
  assert.deepEqual(await browserFlows(), buysDown.flows);
});

test('an empty revenue reply on the very first run is still a failed read', async () => {
  const w = makeWorld(), dir = await tempDir();
  w.fail.add('revenue-empty');
  const r = await runDay(w, dir, 0);
  assert.equal(r.next.sources.revenue.ok, false);
  assert.equal(r.next.revenue, null);
  assert.equal(check(r, 'trend').state, 'unknown');
});

test('a revenue series stuck days in the past is rejected', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('revenue-stale');
  const r = await runDay(w, dir, 1);
  assert.equal(r.next.sources.revenue.ok, false);
  assert.ok(r.next.errors.some(e => /newest day/.test(e)));
});

test('an empty proposal list never turns old proposals into a flood of vote alerts', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('gov-empty');
  await runDay(w, dir, 1);
  w.fail.delete('gov-empty');
  await runDay(w, dir, 2);
  assert.equal(w.issues.length, 0);
});

test('a new vote opens exactly one issue that says who votes', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.proposals = [{ id: '0xnew', title: 'OIP-266: Raise the buyback rate', created: T0 + DAY / 2, start: T0 + DAY / 2, end: T0 + 6 * DAY, state: 'active', choices: ['For', 'Against'], scores: [0, 0], scores_total: 0, votes: 0, symbol: 'OVER', strategies: [{ name: 'erc20-balance-of' }] }, ...w.proposals];
  await runDay(w, dir, 1);
  await runDay(w, dir, 2);
  assert.deepEqual(titles(w), ['[OVER watch] New vote: OIP-266: Raise the buyback rate']);
  assert.match(w.issues[0].body, /Voters: OVER/);
});

test('when the buybacks feed is down, its check is stale and never alerts', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('buybacks');
  const r = await runDay(w, dir, 1);
  assert.equal(check(r, 'cover').stale, true);
  assert.equal(check(r, 'rate').stale, true);
  assert.equal(w.issues.length, 0);
});

test('a pending bridge transfer leaves burn history, float and house receipts unchanged', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  const before = await runDay(w, dir, 0);
  w.locked += 1026;
  const pending = await runDay(w, dir, 1);
  assert.equal(pending.next.supply.bridgeGap, 1026);
  assert.equal(pending.history.at(-1).bridgeGap, 1026);
  w.supply.base += 1026;
  const settled = await runDay(w, dir, 2);
  assert.equal(settled.next.supply.bridgeGap, 0);
  for (const r of [pending, settled]) {
    for (const key of ['burned', 'circulating', 'float']) {
      assert.equal(r.next.supply[key], before.next.supply[key]);
      assert.equal(r.history.at(-1)[key], before.history.at(-1)[key]);
    }
    assert.equal(r.history.at(-1).houseTransfers.burnedRaw, '0');
    assert.equal(check(r, 'houseOver').value, 0);
  }
});

test('a bridge balance that does not match the other chains fails the supply read', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('bridge');
  const r = await runDay(w, dir, 1);
  assert.equal(r.next.sources.supply.ok, false);
  assert.ok(r.next.errors.some(e => /bridge check failed/.test(e)));
  assert.equal(Math.round(r.next.supply.circulating), 53_933_062); // last good reading kept
});

test('a failed betting-pool read is carried over, not counted as zero', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('pool-usdc');
  const r = await runDay(w, dir, 1);
  assert.equal(r.next.sources.pools.ok, false);
  assert.equal(r.next.pools.total, 503_000);
  assert.equal(r.history.at(-1).poolUsdc, null); // history keeps only fresh readings
  assert.equal(r.next.sources.betting.ok, false);
  assert.equal(r.next.betting.usdc.total, 656_300);  // carried over
  assert.equal(r.history.at(-1).bettingUsdc, null);
});

test('a buyback cut opens one issue; a raise opens one "rate up" issue', async () => {
  const cutW = makeWorld(), cutDir = await tempDir();
  await runDay(cutW, cutDir, 0);
  const cutFrom = Math.floor((T0 + DAY) / DAY) * DAY - 7 * DAY;
  cutW.buyback = t => (t >= cutFrom ? 1500 : 2300);
  await runDay(cutW, cutDir, 1);
  await runDay(cutW, cutDir, 2);
  assert.deepEqual(titles(cutW), ['[OVER watch] Buyback rate: Healthy → Watch']);

  const upW = makeWorld(), upDir = await tempDir();
  await runDay(upW, upDir, 0);
  upW.buyback = t => (t >= cutFrom ? 3500 : 2300);
  await runDay(upW, upDir, 1);
  await runDay(upW, upDir, 2);
  assert.deepEqual(titles(upW), ['[OVER watch] Buyback rate up']);
});

test('OVER leaving the house alerts with the wallet; a move into the OVER pools does not', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);   // first reading: pending
  await runDay(w, dir, 1);   // no change: healthy
  w.wallets.ethereum[ADDR.SAFE] -= 1_000_000;
  w.overPool.optimism += 1_000_000;
  await runDay(w, dir, 2);   // internal move
  assert.equal(w.issues.length, 0);
  w.wallets.ethereum[ADDR.SAFE] -= 1_500_000;
  const r = await runDay(w, dir, 3);
  assert.equal(check(r, 'houseOver').state, 'alert');
  assert.match(titles(w).join(), /Healthy → Alert/);
  assert.match(w.issues[0].body, /0xdac0…b0fa on Ethereum: −1\.50M OVER/);
});

test('an alert closes itself when the check is healthy again', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  await runDay(w, dir, 1);
  w.wallets.ethereum[ADDR.SAFE] -= 1_500_000;
  await runDay(w, dir, 2);
  assert.equal(w.issues.filter(i => i.state === 'open').length, 1);
  w.wallets.ethereum[ADDR.SAFE] += 1_500_000;
  await runDay(w, dir, 3);
  assert.equal(w.issues.filter(i => i.state === 'open').length, 0);
});

test('the job reads who controls the betting pools and where their money sits', async () => {
  const w = makeWorld(), dir = await tempDir();
  const r = await runDay(w, dir);
  assert.deepEqual(r.next.errors, []);
  assert.equal(r.next.contracts.length, 11);
  assert.deepEqual([...new Set(r.next.contracts.map(c => c.kind))], ['USDC pool', 'OVER pool', 'ETH pool', 'BTC pool']);
  assert.ok(r.next.contracts.every(c => c.adminOwner === w.adminOwner && c.implementation && c.since === T0 && c.firstSeen === T0));
  const op = r.next.capital.usdc.optimism;
  assert.equal(op.round, 57);
  assert.deepEqual(op.pools.map(p => [p.round, p.amount]), [[1, 50_000], [57, 173_000]]);
  assert.equal(op.pools[0].bets, 1234);                   // default round: all settled
  assert.deepEqual(op.open, { bets: 1237, open: 2, held: 1_500, stakes: 400 });
  assert.deepEqual(op.pools.map(p => p.open), [{ bets: 0, held: 0, stakes: 0 }, { bets: 2, held: 1_500, stakes: 400 }]);
  assert.equal(r.next.capital.over.base.pools.find(p => p.round === 1).amount, 10_000);
});

test('a change to a pool’s code opens one issue and is remembered', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  const old = w.impl('usdc', 'optimism');
  const before = w.impl;
  w.impl = (kind, chain) => (kind === 'usdc' && chain === 'optimism' ? '0x' + '9'.repeat(40) : before(kind, chain));
  const r = await runDay(w, dir, 1);
  assert.deepEqual(r.sent, ['Betting pool code changed on the Optimism USDC pool']);
  const c = r.next.contracts.find(x => x.chain === 'optimism' && x.kind === 'USDC pool');
  assert.equal(c.previous, old);
  assert.equal(c.since, T0 + DAY);
  assert.equal(c.firstSeen, T0);
  assert.ok(r.next.contracts.filter(x => x !== c).every(x => x.since === T0));
  const again = await runDay(w, dir, 2);
  assert.deepEqual(again.sent, []);
});

test('an upgrade key moving on every pool is one issue; a failed read alerts nothing', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('contracts');
  w.adminOwner = '0x' + '7'.repeat(40);
  const failed = await runDay(w, dir, 1);
  assert.equal(failed.next.sources.contracts.ok, false);
  assert.deepEqual(failed.sent, []);
  w.fail.delete('contracts');
  const moved = await runDay(w, dir, 2);
  assert.deepEqual(moved.sent, ['Betting pool contracts changed (11 changes)']);
  assert.equal(w.issues.length, 1);
});

test('too many listed bets are counted, not read, and the rest still loads', async () => {
  const w = makeWorld({ defaultBets: 70_000 }), dir = await tempDir();
  const r = await runDay(w, dir);
  const op = r.next.capital.usdc.optimism;
  assert.match(op.open.skipped, /more than/);
  assert.equal(op.pools.find(p => p.round === 1).amount, 50_000);
  // Without every open bet read, there's no betting-money figure, and the job says so. The ETH and
  // BTC pools share the same limit, so the rest of the house's money isn't read either.
  assert.deepEqual(r.next.errors, ['betting money: not every pool was read in full', 'house money: Optimism WETH pool: more than 60000 bets listed']);
  assert.equal(r.next.sources.betting.ok, false);
  assert.equal(r.next.betting, null);
});

test('with a Blockscout key every chain gets a holder list, and the key never shows', async () => {
  const w = makeWorld(), dir = await tempDir();
  const without = await runDay(w, dir, 0);
  assert.match(without.next.supply.chains.base.holdersError, /403/);
  w.env = { BLOCKSCOUT_API_KEY: w.blockscoutKey };
  const r = await runDay(w, dir, 1);
  for (const c of ['ethereum', 'optimism', 'arbitrum', 'base']) assert.ok(Array.isArray(r.next.supply.chains[c].holders), c);
  w.fail.add('blockscout-keyed');
  const down = await runDay(w, dir, 2);
  assert.ok(Array.isArray(down.next.supply.chains.ethereum.holders));   // public explorer still answers
  assert.match(down.next.supply.chains.base.holdersError, /keyed API: HTTP 503.*public explorer: HTTP 403/);
  assert.ok(!JSON.stringify(down.next).includes(w.blockscoutKey));
});

test('Overtime’s admin multisigs count as house OVER, and their outflows alert with the wallet', async () => {
  const w = makeWorld(), dir = await tempDir();
  for (const c of ['optimism', 'arbitrum', 'base']) w.wallets[c][w.adminOwner] = 700_000;
  const r = await runDay(w, dir, 0);
  assert.deepEqual(r.next.errors, []);
  assert.equal(Math.round(r.next.admin.total), 2_100_000);
  assert.equal(Math.round(r.next.supply.adminOver), 2_100_000);
  assert.equal(Math.round(r.next.supply.house), 15_654_317 + 2_100_000 + 778_300 + 30_000);
  assert.equal(r.history.at(-1).adminOver, 2_100_000);
  await runDay(w, dir, 1);
  w.wallets.optimism[w.adminOwner] -= 600_000;
  const out = await runDay(w, dir, 2);
  assert.equal(check(out, 'houseOver').state, 'alert');
  assert.match(w.issues.at(-1).body, /Admin multisig 0xef2b…a6b8 on Optimism: −600K OVER/);
});

test('ordinary wallets add up their OVER on every chain, Base included', async () => {
  const w = makeWorld(), dir = await tempDir();
  w.env = { BLOCKSCOUT_API_KEY: w.blockscoutKey };
  const whale = '0x' + '6'.repeat(40);
  w.wallets.optimism[whale] = 250_000;
  w.wallets.base[whale] = 100_000;
  const r = await runDay(w, dir, 0);
  assert.deepEqual(r.next.supply.wallets, [{ address: whale, chains: { optimism: 250_000, base: 100_000 }, total: 350_000 }]);
});

test('the rest of the house’s money: stablecoins on every chain, ETH and BTC in coins, casino and Speed Markets', async () => {
  const w = makeWorld(), dir = await tempDir();
  const r = await runDay(w, dir, 0);
  assert.deepEqual(r.next.errors, []);
  const h = r.next.house;
  // Treasury wallets: 1.8M on Ethereum plus USDC on each L2, Base included (DefiLlama has no Base).
  assert.equal(h.wallets.stable, 2_300_000);
  assert.equal(h.wallets.chains.base.stable, 180_000);
  assert.equal(h.wallets.eth, 262);                 // 250 + 5 + 2 (wrapped) + 5
  assert.equal(h.wallets.btc, 0.3);
  // ETH pools on three chains: 50 now + 15 default + 0.4 house share of open bets, each.
  assert.equal(h.pools.eth, 196.2);
  assert.equal(h.pools.btc, 2.2);
  assert.deepEqual(h.pools.chains.base.map(p => [p.token, p.idle, p.defaultPool, p.onBets, p.openBets]), [['WETH', 65, 15, 0.4, 1], ['cbBTC', 0.7, 0.2, 0.4, 1]]);
  assert.deepEqual([h.games.stable, h.games.eth, h.games.over], [12_000, 3, 30_000]);
  const row = r.history.at(-1);
  assert.deepEqual([row.walletStable, row.gamesUsdc, row.gamesOver], [2_300_000, 12_000, 30_000]);
  assert.deepEqual(row.eth, [262, 196.2, 3]);
  assert.deepEqual(row.btc, [0.3, 2.2, 0]);
  assert.deepEqual([row.ethPrice, row.btcPrice], [1700, 60_000]);
  // Until there are 30 days of these readings the bankroll grades the treasury alone.
  assert.match(check(r, 'bankroll').text, /joins this check from/);
  // A month on, with 20 ETH lost from the pools and ETH's price halved, only the lost coins count.
  for (let d = 1; d <= 30; d++) await runDay(w, dir, d);
  w.otherPool.eth -= 20 / 3;
  w.prices.eth = 850;
  const later = await runDay(w, dir, 31);
  assert.equal(later.stats.bankrollMode, 'full');
  const before = later.history.find(x => x.date === r.history.at(-1).date);
  const v = x => x.walletStable + x.bettingUsdc + x.gamesUsdc + (x.eth[0] + x.eth[1] + x.eth[2]) * 850 + (x.btc[0] + x.btc[1] + x.btc[2]) * 60_000;
  assert.ok(Math.abs(later.stats.change30 - (v(later.history.at(-1)) / v(before) - 1)) < 1e-9);
  assert.ok(later.stats.change30 < 0 && later.stats.change30 > -0.01);
});

test('a failed read of the house’s money is carried over, not counted as zero', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('game');
  const r = await runDay(w, dir, 1);
  assert.equal(r.next.sources.house.ok, false);
  assert.ok(r.next.errors.some(e => /^house money: a balance on Optimism didn’t load/.test(e)));
  assert.equal(r.next.house.games.over, 30_000);         // carried over
  const row = r.history.at(-1);
  assert.deepEqual([row.walletStable, row.gamesUsdc, row.gamesOver, row.eth, row.houseOver], [null, null, null, null, null]);
  assert.equal(check(r, 'houseOver').stale, true);
  assert.equal(w.issues.length, 0);
  w.fail.delete('game');
  w.fail.add('prices');
  const p = await runDay(w, dir, 2);
  assert.equal(p.next.sources.majors.ok, false);
  assert.equal(p.history.at(-1).ethPrice, null);
  assert.deepEqual(p.history.at(-1).eth, [262, 196.2, 3]);  // coins still counted
});

test('a buyback reduces float once, even when its tokens later reach treasury and are burned', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  const { optimism, base } = OVER.buybackContracts;
  w.wallets.optimism[optimism] = 570_000;
  w.wallets.base[base] = 1_000;
  const start = await runDay(w, dir, 0);
  assert.equal(start.next.supply.buybackInventory, 571_000);
  assert.equal(start.next.supply.float, start.next.supply.circulating - start.next.supply.house - 571_000);

  w.wallets.optimism[optimism] += 13_547;
  const bought = await runDay(w, dir, 1);
  assert.equal(bought.next.supply.float, start.next.supply.float - 13_547);

  w.wallets.optimism[optimism] -= 580_000;
  w.wallets.optimism[ADDR.TRE] += 580_000;
  const moved = await runDay(w, dir, 2);
  assert.equal(moved.next.supply.house, bought.next.supply.house + 580_000);
  assert.equal(moved.next.supply.float, bought.next.supply.float);

  w.wallets.ethereum[ADDR.TRE] -= 800_000;
  w.dead += 800_000;
  const burned = await runDay(w, dir, 3);
  assert.equal(burned.next.supply.circulating, moved.next.supply.circulating - 800_000);
  assert.equal(burned.next.supply.float, moved.next.supply.float);
  assert.equal(burned.history.at(-1).float, Math.round(burned.next.supply.float));
});

test('an incomplete inventory read withholds adjusted float and House OVER’s grade', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  w.wallets.optimism[OVER.buybackContracts.optimism] = 573_000;
  const first = await runDay(w, dir, 0);
  w.fail.add('buyback-inventory-base');
  const failed = await runDay(w, dir, 1);
  assert.deepEqual(failed.next.sources.buybackInventory, { ok: false, asOf: first.next.generatedAt });
  assert.equal(failed.next.supply.buybackInventory, 573_000);
  assert.equal(failed.next.supply.float, null);
  assert.equal(failed.next.supply.floatUsd, null);
  assert.equal(failed.history.at(-1).float, null);
  assert.equal(failed.history.at(-1).buybackInventory, null);
  // Without the buyback contracts' OVER, a burn or a handover can't be told from a sale: no alerts.
  assert.equal(check(failed, 'houseOver').stale, true);

  w.fail.clear();
  w.wallets.optimism[OVER.buybackContracts.optimism] = 0;
  const recovered = await runDay(w, dir, 2);
  assert.equal(recovered.next.sources.buybackInventory.ok, true);
  assert.equal(recovered.history.at(-1).buybackInventory, 0);
  assert.equal(recovered.next.supply.float, recovered.next.supply.circulating - recovered.next.supply.house);
});

test('a treasury burn and a handover from the buyback contract aren’t OVER leaving the house', async () => {
  const w = makeWorld(), dir = await tempDir();
  const safebox = OVER.buybackContracts.optimism;
  w.wallets.optimism[safebox] = 600_000;
  await runDay(w, dir, 0);
  w.wallets.optimism[safebox] -= 580_000;
  w.wallets.optimism[ADDR.TRE] += 580_000;
  w.wallets.ethereum[ADDR.SAFE] -= 800_000;
  w.transfer('ethereum', 1, ADDR.SAFE, '0x000000000000000000000000000000000000dead', 800_000);
  w.transfer('optimism', 1, safebox, ADDR.TRE, 580_000);
  w.dead += 800_000;
  const r = await runDay(w, dir, 1);
  const c = check(r, 'houseOver');
  assert.equal(c.state, 'good');
  assert.ok(Math.abs(c.value) < 1e-6);
  const checkpoint = r.history.at(-1).houseTransfers;
  assert.equal(checkpoint.burnedRaw, String(800_000n * 10n ** 18n));
  assert.equal(checkpoint.events.filter(e => e.kind === 'internal').length, 1);
  assert.match(r.next.alertDetail.houseOver, /etherscan\.io\/tx\//);
  assert.match(r.next.alertDetail.houseOver, /580,000|580K/);
  assert.equal(w.issues.length, 0);
});

test('a check that starts out at Watch or Alert opens an issue', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);   // House OVER: not comparable yet
  w.wallets.ethereum[ADDR.SAFE] -= 1_500_000;
  const r = await runDay(w, dir, 1);
  assert.equal(check(r, 'houseOver').state, 'alert');
  assert.match(titles(w).join(), /Not comparable yet → Alert/);
});


test('a chain log outage withholds the grade and the next run catches up exactly once', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  w.fail.add('logs-base');
  const down = await runDay(w, dir, 1);
  assert.equal(down.history.at(-1).houseTransfers, null);
  assert.equal(check(down, 'houseOver').state, 'unknown');
  assert.equal(down.next.sources.houseTransfers.ok, false);
  w.fail.clear();
  const recovered = await runDay(w, dir, 2);
  const checkpoint = recovered.history.at(-1).houseTransfers;
  assert.equal(checkpoint.events.filter(e => e.kind === 'purchase').length, 2);
  assert.equal(check(recovered, 'houseOver').state, 'good');
  const repeat = await runDay(w, dir, 2);
  assert.deepEqual(repeat.history.at(-1).houseTransfers, checkpoint);
  const archived = JSON.parse(await readFile(path.join(dir, 'history.json'), 'utf8'));
  const published = JSON.parse(await readFile(path.join(dir, 'browser-history.json'), 'utf8'));
  assert.deepEqual(archived.at(-1).houseTransfers, checkpoint);
  assert.deepEqual(published, browserHistory(archived));
});

test('an unrelated burn cannot cancel a distribution from house wallets', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  await runDay(w, dir);
  w.dead += 900_000;
  w.wallets.ethereum[ADDR.SAFE] -= 900_000;
  const r = await runDay(w, dir, 1);
  assert.equal(check(r, 'houseOver').state, 'alert');
  assert.equal(r.history.at(-1).houseTransfers.burnedRaw, '0');
});

test('a failed OVER log scan retains pinned bankroll evidence without exposing extra browser data', async () => {
  const w = makeWorld({ defaultBets: 1 }), dir = await tempDir();
  const first = await runDay(w, dir);
  assert.equal(first.history.at(-1).moneyBlocks, undefined);
  w.fail.add('logs-base');
  const down = await runDay(w, dir, 7);
  const row = down.history.at(-1);
  assert.equal(row.houseTransfers, null);
  assert.equal(down.next.sources.houseTransfers.ok, false);
  assert.equal(row.moneyAsOf, down.next.generatedAt);
  assert.deepEqual(Object.keys(row.moneyBlocks).sort(), ['base', 'optimism']);
  const reserve = down.next.flowReserves.to;
  assert.equal(reserve.asOf, row.moneyAsOf);
  for (const [chain, pin] of Object.entries(row.moneyBlocks)) {
    assert.deepEqual(pin, { number: reserve.chains[chain].block, hash: reserve.chains[chain].hash });
  }
  const compact = JSON.parse(await readFile(path.join(dir, 'browser-history.json'), 'utf8'));
  assert.equal(compact.at(-1).moneyBlocks, undefined);
  assert.equal(compact.at(-1).moneyAsOf, row.moneyAsOf);
  w.fail.add('pool-usdc');
  const missing = await runDay(w, dir, 8);
  assert.equal(missing.history.at(-1).moneyBlocks, undefined);
  assert.equal(missing.history.at(-1).moneyAsOf, null);
});


test('a missing SafeBox receipt invalidates the interval until the totals reconcile', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  await runDay(w, dir);
  const box = OVER.buybackContracts.optimism;
  w.wallets.optimism[box] = 245;
  const incomplete = await runDay(w, dir, 1);
  assert.equal(incomplete.history.at(-1).houseTransfers, null);
  assert.equal(check(incomplete, 'houseOver').state, 'unknown');
  w.transfer('optimism', 1, '0x' + '2'.repeat(40), box, 245);
  w.wallets.ethereum[ADDR.SAFE] -= 900_000;
  const recovered = await runDay(w, dir, 2);
  assert.equal(recovered.history.at(-1).houseTransfers.boughtRaw, '0');
  assert.equal(check(recovered, 'houseOver').state, 'alert');
  assert.equal(w.issues.length, 1);
});

test('the THALES swap contracts count as house OVER: a top-up is not an outflow, a payout is', async () => {
  const w = makeWorld(), dir = await tempDir();
  const swap = OVER.swapContracts.optimism, user = '0x' + '7'.repeat(40);
  w.wallets.optimism[swap] = 100_000;
  w.wallets.arbitrum[OVER.swapContracts.arbitrum] = 50_000;
  const first = await runDay(w, dir, 0);
  assert.deepEqual(first.next.errors, []);
  assert.equal(first.next.swap.total, 150_000);
  assert.deepEqual(first.next.swap.chains, { ethereum: 0, optimism: 100_000, arbitrum: 50_000, base: 0 });
  assert.equal(first.next.supply.swapOver, 150_000);
  assert.equal(Math.round(first.next.supply.house), 16_462_617 + 150_000);
  assert.equal(Math.round(first.next.supply.float), 53_933_062 - 16_462_617 - 150_000);
  assert.deepEqual([first.history.at(-1).def, first.history.at(-1).swapOver, first.history.at(-1).houseOver], [6, 150_000, 16_612_617]);
  assert.ok(first.history.at(-1).houseTransfers.ownersByChain.optimism.includes(swap));
  // The swap contracts aren't outside holders.
  assert.ok(!first.next.supply.wallets.some(x => Object.values(OVER.swapContracts).includes(x.address)));

  // The treasury refills the Optimism contract with 300K, and a THALES holder swaps for 20K.
  w.wallets.optimism[ADDR.TRE] -= 300_000;
  w.wallets.optimism[swap] += 280_000;
  w.transfer('optimism', 1, ADDR.TRE, swap, 300_000);
  w.transfer('optimism', 1, swap, user, 20_000);
  const r = await runDay(w, dir, 1);
  const c = check(r, 'houseOver');
  assert.equal(c.state, 'good');
  assert.ok(Math.abs(c.value - -20_000 / 16_612_617) < 1e-7, String(c.value));   // within a token: the row keeps whole tokens
  assert.match(c.text, /the THALES swap contracts \(\+280K\)/);
  const events = r.history.at(-1).houseTransfers.events.filter(e => e.kind !== 'purchase');
  assert.deepEqual(events.map(e => [e.kind, e.from, e.to]), [['internal', ADDR.TRE, swap], ['external', swap, user]]);
  assert.match(r.next.alertDetail.houseOver, /Internal transfer · 300,000 OVER · Optimism · treasury to THALES swap contract/);
  assert.match(r.next.alertDetail.houseOver, /1 THALES swap payout totaling 20,000 OVER/);
  assert.equal(r.history.at(-1).houseOwned, undefined);   // a swapper isn't looked up
  assert.equal(w.issues.length, 0);

  // A failed read of the contracts withholds float and the grade, and never counts as zero.
  w.fail.add('swap');
  const down = await runDay(w, dir, 2);
  assert.equal(down.next.sources.swap.ok, false);
  assert.equal(down.next.swap.total, 430_000);          // carried over
  assert.equal(down.next.supply.float, null);
  assert.deepEqual([down.history.at(-1).swapOver, down.history.at(-1).houseOver, down.history.at(-1).houseTransfers], [null, null, null]);
  assert.equal(check(down, 'houseOver').stale, true);
  assert.equal(w.issues.length, 0);
});

test('readings from before the swap contracts were counted restart the comparison, not an inflow', async () => {
  const w = makeWorld(), dir = await tempDir();
  const swap = OVER.swapContracts.optimism;
  w.wallets.optimism[swap] = 300_000;
  const before = await runDay(w, dir, 0);
  // Rewrite day 0 the way the job published it before definition 5.
  const file = path.join(dir, 'history.json');
  const rows = JSON.parse(await readFile(file, 'utf8'));
  const row = rows.at(-1), all = new Set(Object.values(OVER.swapContracts));
  row.def = 4;
  row.houseOver -= row.swapOver;
  row.float += row.swapOver;
  delete row.swapOver;
  for (const list of ['ownersByChain', 'internalByChain']) for (const chain of Object.keys(row.houseTransfers[list])) {
    row.houseTransfers[list][chain] = row.houseTransfers[list][chain].filter(a => !all.has(a));
  }
  await writeFile(file, JSON.stringify(rows));

  const r = await runDay(w, dir, 1);
  const c = check(r, 'houseOver'), checkpoint = r.history.at(-1).houseTransfers;
  assert.equal(c.state, 'pending');
  assert.equal(checkpoint.startDate, r.history.at(-1).date);
  assert.deepEqual([checkpoint.boughtRaw, checkpoint.events.length], ['0', 0]);
  assert.equal(r.history.at(-1).houseOver, before.history.at(-1).houseOver);
  assert.deepEqual(r.stats.overEvidence.float, []);
  assert.equal(w.issues.length, 0);
  // The next day compares two readings made on the same basis.
  const next = await runDay(w, dir, 2);
  assert.equal(check(next, 'houseOver').state, 'good');
  assert.equal(next.stats.overBase.t, Date.parse(r.history.at(-1).date) / 1000);
});

test('OVER sent to an address Overtime controls is labelled, and still counted until it is on the house list', async () => {
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  const admin = w.adminOwner, [s1, s2] = ADDR.SIGNERS;
  const contract = '0x' + 'c1'.repeat(20), proxy = '0x' + 'c2'.repeat(20), key = '0x' + 'c3'.repeat(20);
  const ourSafe = '0x' + 'c4'.repeat(20), theirSafe = '0x' + 'c5'.repeat(20), wallet = '0x' + 'c6'.repeat(20), theirs = '0x' + 'c7'.repeat(20);
  w.owned.optimism = { [contract]: admin, [key]: admin, [theirs]: '0x' + 'd0'.repeat(20) };
  w.upgradeKeys.optimism = { [proxy]: key };
  w.safes.optimism[ourSafe] = { signers: [s1, s2, '0x' + 'd1'.repeat(20)], threshold: 2 };      // Overtime's signers can move it alone
  w.safes.optimism[theirSafe] = { signers: [s1, '0x' + 'd2'.repeat(20), '0x' + 'd3'.repeat(20)], threshold: 2 };
  const first = await runDay(w, dir, 0);
  assert.deepEqual(first.next.errors, []);
  assert.deepEqual(first.next.control.signers, [...ADDR.SIGNERS].sort());
  assert.equal(first.next.control.safes.length, 4);          // the treasury Safe and three admin multisigs
  assert.equal(first.history.at(-1).houseOwned, undefined);

  const sent = [[contract, 300_000], [proxy, 20_000], [ourSafe, 10_000], [theirSafe, 5_000], [wallet, 4_000], [theirs, 1_000]];
  for (const [to, amount] of sent) { w.wallets.optimism[ADDR.TRE] -= amount; w.transfer('optimism', 1, ADDR.TRE, to, amount); }
  const r = await runDay(w, dir, 1);
  assert.deepEqual(r.next.errors, []);
  assert.deepEqual(r.history.at(-1).houseOwned, [
    { chain: 'optimism', address: contract, how: 'owner', by: 'admin multisig' },
    { chain: 'optimism', address: proxy, how: 'upgrade key', by: 'admin multisig' },
    { chain: 'optimism', address: ourSafe, how: 'signers', by: 'signers' }
  ]);
  // The label changes no figure: all 340K still counts as outflow.
  const c = check(r, 'houseOver');
  assert.equal(c.state, 'alert');
  assert.ok(Math.abs(c.value - -340_000 / 16_462_617) < 1e-9);
  assert.match(c.text, /Of the transfers out, 330K OVER went to addresses Overtime controls that aren’t counted as house OVER, so that part may not have reached the market\./);
  const detail = r.next.alertDetail.houseOver;
  assert.match(detail, /Transfer to an address Overtime controls · 300,000 OVER · Optimism · 0x1777…6376 → 0xc1c1…c1c1 · owned by Overtime’s admin multisig, not counted as house OVER/);
  assert.match(detail, /20,000 OVER · Optimism · 0x1777…6376 → 0xc2c2…c2c2 · upgrade key held by Overtime’s admin multisig, not counted/);
  assert.match(detail, /10,000 OVER · Optimism · 0x1777…6376 → 0xc4c4…c4c4 · a multisig Overtime’s signers control, not counted/);
  assert.equal((detail.match(/Transfer to an untracked address/g) || []).length, 3);
  // The alert says it up front.
  assert.equal(w.issues.length, 1);
  assert.match(w.issues[0].body, /330K OVER went to addresses Overtime controls/);
  // The page gets the same labels from the compact history.
  const published = JSON.parse(await readFile(path.join(dir, 'browser-history.json'), 'utf8'));
  assert.deepEqual(published.at(-1).houseOwned, r.history.at(-1).houseOwned);

  // A failed lookup leaves the receipts unlabelled and the grade as it was.
  w.fail.add('signers');
  const again = await runDay(w, dir, 1);
  assert.ok(again.next.errors.some(e => /^Overtime signers: /.test(e)));
  assert.deepEqual(again.next.control, r.next.control);          // carried over
  assert.equal(check(again, 'houseOver').value, c.value);
});

// Rows as the job wrote them on an earlier wallet list: 1 (no `bank`) is the two treasury wallets alone.
async function onOldList(dir, bank) {
  const file = path.join(dir, 'history.json');
  const rows = JSON.parse(await readFile(file, 'utf8'));
  for (const row of rows) { if (bank > 1) row.bank = bank; else delete row.bank; }
  await writeFile(file, JSON.stringify(rows));
  return rows;
}
const fillLog = async dir => JSON.parse(await readFile(path.join(dir, 'bankroll-fill.json'), 'utf8'));
const short = e => `${e.date} ${e.chain} ${e.address.slice(0, 6)} list ${e.bank} @${e.block}: ${e.stable} / ${e.eth} / ${e.btc}`;

test('wallets added to the bankroll are read at each earlier row’s own block and added to that row', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  await runDay(w, dir, 1);
  const before = await onOldList(dir, 1);
  assert.deepEqual(before.map(r => [r.walletStable, r.eth[0], r.btc[0]]), [[2_300_000, 262, 0.3], [2_300_000, 262, 0.3]]);
  // What the later wallets hold today, and two that held less at the first row's block.
  const block0 = before[0].houseTransfers.blocks.arbitrum.number, block1 = before[1].houseTransfers.blocks.arbitrum.number;
  w.houseBal.arbitrum[ADDR.ARB_SAFE] = { USDC: 50_000, ETH: 10, WETH: 32 };
  w.houseBal.optimism[ADDR.OP_SAFE] = { USDC: 60_000, USDT: 140_000, WETH: 8 };
  w.houseBal.optimism[ADDR.ADMIN.optimism] = { USDC: 140_000 };
  w.houseBal.arbitrum[ADDR.ADMIN.arbitrum] = { USDC: 20_000 };
  w.houseBal.base[ADDR.ADMIN.base] = { USDC: 22_000, cbBTC: 0.0002 };
  w.balAt = (c, who, block) => (block !== block0 ? null
    : c === 'arbitrum' && who === ADDR.ARB_SAFE ? { USDC: 40_000, ETH: 10, WETH: 32 }
    : c === 'optimism' && who === ADDR.ADMIN.optimism ? { USDC: 139_000 } : null);

  const r = await runDay(w, dir, 2);
  assert.deepEqual(r.next.errors, []);
  assert.deepEqual(r.history.map(h => [h.date, h.bank, h.walletStable, h.eth[0], h.btc[0]]), [
    ['2026-11-20', 3, 2_300_000 + 40_000 + 200_000 + 139_000 + 20_000 + 22_000, 312, 0.3002],
    ['2026-11-21', 3, 2_732_000, 312, 0.3002],
    ['2026-11-22', 3, 2_732_000, 312, 0.3002]     // today's reading counts them live
  ]);
  // Today's snapshot keeps the admin multisigs apart from the treasury wallets.
  assert.equal(r.next.house.wallets.chains.arbitrum.stable, 270_000);
  assert.equal(r.next.house.wallets.chains.optimism.stable, 300_000);
  assert.deepEqual(r.next.house.admin, {
    stable: 182_000, eth: 0, btc: 0.0002, over: 0,
    chains: { optimism: { stable: 140_000, eth: 0, btc: 0, over: 0 }, arbitrum: { stable: 20_000, eth: 0, btc: 0, over: 0 }, base: { stable: 22_000, eth: 0, btc: 0.0002, over: 0 } }
  });
  // Nothing else in the earlier rows moved.
  for (const [i, row] of before.entries()) {
    const { walletStable, eth, btc, bank, ...rest } = r.history[i];
    const { walletStable: s0, eth: e0, btc: b0, ...old } = row;
    assert.deepEqual(rest, old);
    assert.deepEqual([eth[1], eth[2], btc[1], btc[2]], [e0[1], e0[2], b0[1], b0[2]]);
  }
  // The log says what was added, for which wallet, and at which block.
  const log = await fillLog(dir);
  assert.deepEqual(log.map(short).sort(), [
    `2026-11-20 arbitrum 0x0089 list 3 @${block0}: 20000 / 0 / 0`,
    `2026-11-20 arbitrum 0x2902 list 2 @${block0}: 40000 / 42 / 0`,
    `2026-11-20 base 0xf334 list 3 @${block0}: 22000 / 0 / 0.0002`,
    `2026-11-20 optimism 0x4898 list 3 @${block0}: 200000 / 8 / 0`,
    `2026-11-20 optimism 0xef2b list 3 @${block0}: 139000 / 0 / 0`,
    `2026-11-21 arbitrum 0x0089 list 3 @${block1}: 20000 / 0 / 0`,
    `2026-11-21 arbitrum 0x2902 list 2 @${block1}: 50000 / 42 / 0`,
    `2026-11-21 base 0xf334 list 3 @${block1}: 22000 / 0 / 0.0002`,
    `2026-11-21 optimism 0x4898 list 3 @${block1}: 200000 / 8 / 0`,
    `2026-11-21 optimism 0xef2b list 3 @${block1}: 140000 / 0 / 0`
  ]);
  // The page's history carries the new figures.
  const published = JSON.parse(await readFile(path.join(dir, 'browser-history.json'), 'utf8'));
  assert.deepEqual(published.map(h => [h.bank, h.walletStable]), [[3, 2_721_000], [3, 2_732_000], [3, 2_732_000]]);

  // A second run has nothing left to do and doesn't touch the log.
  const again = await runDay(w, dir, 2);
  assert.deepEqual(again.history.map(h => h.walletStable), [2_721_000, 2_732_000, 2_732_000]);
  assert.deepEqual(await fillLog(dir), log);
});

test('a row already on a later list gets only the wallets it lacks', async () => {
  const w = makeWorld(), dir = await tempDir();
  w.houseBal.arbitrum[ADDR.ARB_SAFE] = { USDC: 50_000 };
  await runDay(w, dir, 0);
  const before = await onOldList(dir, 2);                       // as if read when the list ended at the Arbitrum Safe
  assert.equal(before[0].walletStable, 2_350_000);
  w.houseBal.optimism[ADDR.OP_SAFE] = { USDT: 200_000 };
  w.houseBal.base[ADDR.ADMIN.base] = { USDC: 22_000 };
  const r = await runDay(w, dir, 1);
  assert.deepEqual(r.next.errors, []);
  assert.deepEqual(r.history.map(h => [h.bank, h.walletStable]), [[3, 2_572_000], [3, 2_572_000]]);
  assert.deepEqual((await fillLog(dir)).map(e => [e.address.slice(0, 6), e.bank, e.stable]).sort(), [['0x0089', 3, 0], ['0x4898', 3, 200_000], ['0xef2b', 3, 0], ['0xf334', 3, 22_000]]);
});

test('an earlier reading that can’t be read stays out of the bankroll comparison until it is filled in', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  await runDay(w, dir, 1);
  await onOldList(dir, 1);
  w.houseBal.arbitrum[ADDR.ARB_SAFE] = { USDC: 50_000 };
  w.fail.add('archive');                                       // no provider serves the earlier blocks
  const r = await runDay(w, dir, 2);
  assert.ok(r.next.errors.some(e => /^earlier bankroll readings: 2 not filled in yet, first 2026-11-20 \(/.test(e)), r.next.errors.join(' | '));
  assert.deepEqual(r.history.map(h => [h.bank, h.walletStable]), [[undefined, 2_300_000], [undefined, 2_300_000], [3, 2_350_000]]);
  // Only today's reading is on the new list, so nothing is compared with the older ones.
  assert.deepEqual(readingsFromHistory(r.history).map(x => x.t), [T0 - T0 % DAY + 2 * DAY]);
  assert.deepEqual(r.flows, { ready: false, days: 0, since: T0 - T0 % DAY + 2 * DAY });
  assert.ok(r.next.sources.house.ok);                          // today's own reading is unaffected

  // A row whose saved block hash doesn't match the chain is left alone too, whole: the wallets
  // on its other chains aren't added without it.
  w.fail.delete('archive');
  w.houseBal.optimism[ADDR.OP_SAFE] = { USDT: 200_000 };
  const file = path.join(dir, 'history.json');
  const rows = JSON.parse(await readFile(file, 'utf8'));
  rows[0].houseTransfers.blocks.arbitrum.hash = '0x' + 'ab'.repeat(32);
  await writeFile(file, JSON.stringify(rows));
  const next = await runDay(w, dir, 2);
  assert.ok(next.next.errors.some(e => /1 not filled in yet, first 2026-11-20 \(arbitrum block \d+ doesn’t match its saved hash\)/.test(e)), next.next.errors.join(' | '));
  assert.deepEqual(next.history.map(h => [h.bank, h.walletStable]), [[undefined, 2_300_000], [3, 2_550_000], [3, 2_550_000]]);
  assert.equal(readingsFromHistory(next.history).length, 2);

  // Once the block can be read again, the row joins the others.
  const fixed = JSON.parse(await readFile(file, 'utf8'));
  fixed[0].houseTransfers.blocks.arbitrum.hash = r.history[0].houseTransfers.blocks.arbitrum.hash;
  await writeFile(file, JSON.stringify(fixed));
  const last = await runDay(w, dir, 2);
  assert.deepEqual(last.next.errors, []);
  assert.deepEqual(last.history.map(h => [h.bank, h.walletStable]), [[3, 2_550_000], [3, 2_550_000], [3, 2_550_000]]);
  assert.equal(readingsFromHistory(last.history).length, 3);
});

test('today’s own row is not filled in: the run replaces it with a live reading', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir, 0);
  await runDay(w, dir, 1);
  await onOldList(dir, 1);
  w.houseBal.arbitrum[ADDR.ARB_SAFE] = { USDC: 50_000 };
  const r = await runDay(w, dir, 1);                           // a second run on the same date
  assert.deepEqual(r.next.errors, []);
  assert.deepEqual(r.history.map(h => [h.bank, h.walletStable]), [[3, 2_350_000], [3, 2_350_000]]);
  assert.deepEqual([...new Set((await fillLog(dir)).map(e => e.date))], ['2026-11-20']);
});

test('a single missing buyback value retains the previous feed and withholds alerts', async () => {
  const w = makeWorld(), dir = await tempDir();
  const saved = await runDay(w, dir);
  w.buyback = t => t === Math.floor(T0 / DAY) * DAY - 16 * DAY ? null : 2300;
  const today = await runDay(w, dir, 1);
  assert.deepEqual(today.next.buybacks, saved.next.buybacks);
  assert.equal(today.next.sources.buybacks.ok, false);
  assert.equal(check(today, 'cover').stale, true);
  assert.ok(today.next.errors.some(e => e.includes('90 closed days')));
  assert.equal(w.issues.length, 0);
});

test('Base fallback gets candidate addresses only, verifies balances and leaves supply unchanged', async () => {
  const whale = '0x' + '4'.repeat(40);
  const w = makeWorld({ autoBuy: false }), dir = await tempDir();
  w.wallets.base[whale] = 123456;
  w.wallets.optimism[whale] = 2000;
  const before = await runDay(w, dir);
  const fetch = w.fetch;
  let receivedKey = false;
  w.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://api.gopluslabs.io/')) return fetch(url, opts);
    receivedKey ||= Boolean(opts?.headers?.authorization);
    return Response.json({ code: 1, result: { [OVER.tokens.base]: { holders: [
      { address: whale, is_contract: 0, balance: '99000000', tag: 'TokenPool' },
      { address: whale, is_contract: 0 }, { address: 'invalid', is_contract: 1 }
    ] } } });
  };
  const after = await runDay(w, dir, 1);
  assert.equal(receivedKey, false);
  assert.equal(after.next.supply.chains.base.holderSource, 'GoPlus');
  assert.deepEqual(after.next.supply.chains.base.holders, [{ address: whale, contract: false, name: null, tokens: 123456 }]);
  assert.equal(after.next.supply.wallets[0].total, 125456);
  for (const name of ['burned', 'circulating', 'float']) assert.equal(after.next.supply[name], before.next.supply[name]);
});
