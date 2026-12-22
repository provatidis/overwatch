import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { refreshDue } from '../lib/schedule.js';
import { historicalHouseReading } from '../scripts/snapshot.mjs';
import { makeWorld, runDay, tempDir } from './fake-world.js';

function intercept(w, edit) {
  const fetch = w.fetch, providers = [], tags = [];
  w.fetch = async (url, opts) => {
    const req = opts?.body && JSON.parse(opts.body);
    if (['eth_call', 'eth_getStorageAt'].includes(req?.method)) tags.push(req.params.at(-1));
    const reply = await fetch(url, opts);
    if (req?.method !== 'eth_getBlockByNumber' || req.params[0] !== 'finalized' || !url.includes('base')) return reply;
    providers.push(new URL(url).hostname);
    const json = await reply.json();
    edit(json.result, providers.length);
    return Response.json(json);
  };
  return { providers, tags };
}
const time = t => '0x' + t.toString(16);

test('a stale or malformed Base reply tries the next provider before reading balances', async () => {
  const w = makeWorld(), dir = await tempDir();
  const { providers, tags } = intercept(w, (header, attempt) => {
    if (attempt === 1) header.timestamp = time(w.now - 3601);
    if (attempt === 2) header.hash = '0x1234';
  });
  const { next, history } = await runDay(w, dir);
  assert.equal(new Set(providers).size, 3);
  assert.ok(tags.length > 0 && tags.every(tag => /^0x[0-9a-f]+$/.test(tag)));
  assert.deepEqual(next.errors, []);
  assert.equal(next.sources.houseTransfers.ok, true);
  assert.equal(history.at(-1).houseTransfers.blocks.base.timestamp, w.now);
});

test('failed intraday refresh keeps the verified checkpoint and suppresses unpinned reads until recovery', async () => {
  const w = makeWorld(), dir = await tempDir();
  await runDay(w, dir);
  const good = await runDay(w, dir, 1);
  const charts = () => readFile(join(dir, 'browser-history.json'), 'utf8');
  const before = await charts();
  let outage = true;
  const { providers, tags } = intercept(w, header => {
    if (outage) header.timestamp = time(w.now - 3700);
  });
  const { next, history } = await runDay(w, dir, 1.1);
  assert.equal(new Set(providers).size, 3);
  assert.equal(tags.length, 0);
  assert.match(next.errors.join(' '), /base: outdated finalized block/);
  for (const key of ['supply', 'admin', 'betting', 'house', 'contracts', 'pools', 'overPools', 'buybackInventory', 'swap', 'houseTransfers']) {
    assert.deepEqual(next.sources[key], { ok: false, asOf: good.next.generatedAt }, key);
  }
  assert.equal(next.sources.revenue.ok, true);
  assert.equal(next.supply.burned, good.next.supply.burned);
  assert.equal(next.supply.float, null);
  assert.equal(next.checks.find(c => c.id === 'houseOver').state, 'unknown');
  assert.ok(refreshDue(next, w.now * 1000).run);
  assert.deepEqual(history.at(-1), JSON.parse(JSON.stringify(good.history.at(-1))));
  assert.equal(await charts(), before);
  outage = false;
  const recovered = await runDay(w, dir, 1.2);
  assert.equal(recovered.history.length, good.history.length);
  assert.equal(recovered.history.at(-1).houseTransfers.asOf, w.now);
  assert.equal(recovered.next.sources.houseTransfers.ok, true);
  assert.equal(refreshDue(recovered.next, w.now * 1000).run, false);
});

test('future-dated blocks on the first run never create balances or receipts', async () => {
  const w = makeWorld(), dir = await tempDir();
  const { tags } = intercept(w, header => { header.timestamp = time(w.now + 61); });
  const { next, history } = await runDay(w, dir);
  assert.equal(tags.length, 0);
  assert.equal(next.supply, null);
  assert.equal(next.sources.house.ok, false);
  assert.equal(history.at(-1).walletStable, null);
  assert.equal(history.at(-1).houseTransfers, null);
  assert.ok(next.sources.buybacks.ok);
});

test('a historical replay reads only from the archive providers it was given', async () => {
  const w = makeWorld(), dir = await tempDir();
  const { history } = await runDay(w, dir);
  const row = history.at(-1), used = new Set();
  const replay = await historicalHouseReading({
    blocks: row.houseTransfers.blocks,
    fetchImpl: async url => { throw new Error('read from an everyday provider: ' + url); },
    async rpc(chain, method, params) {
      used.add(chain);
      const reply = await (await w.fetch('https://archive-' + chain + '.test', { method: 'POST', body: JSON.stringify({ method, params }) })).json();
      if (reply.error) throw new Error(reply.error.message);
      return reply.result;
    }
  });
  assert.deepEqual([...used].sort(), ['arbitrum', 'base', 'ethereum', 'optimism']);
  for (const key of ['houseOver', 'treasuryOver', 'adminOver', 'bettingOver', 'gamesOver', 'swapOver', 'buybackInventory', 'float']) {
    assert.equal(replay[key], row[key], key);
  }
});
