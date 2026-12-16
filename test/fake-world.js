// A small, consistent fake of everything the snapshot job talks to: DefiLlama, CoinGecko,
// the chains (RPC), Blockscout, DexScreener, Snapshot and GitHub. Tests change its fields
// between runs to stage failures, cuts, raises and treasury movements.
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OVER, HOUSE, DEAD } from '../lib/config.js';
import { run } from '../scripts/snapshot.mjs';
import { MULTICALL3, decodeAggregate3Calls, encodeAggregate3Results } from '../lib/multicall.js';

export const DAY = 86400;
export const T0 = Date.UTC(2026, 10, 20, 4, 17) / 1000; // a normal 04:17 UTC run
const lc = a => a.toLowerCase();
const SAFE = '0xdac09f37e132d91b962f30e6ec40d2d08b82b0fa';
const TRE = '0x1777c6d588fd931751762836811529c0073d6376';
const BRIDGE = lc(OVER.locked.ethereum[0]);
const SIGNERS = [1, 2, 3, 4].map(n => '0x' + ('5' + n).repeat(20));   // people who sign for Overtime's multisigs
const idx = chain => Object.keys(OVER.tokens).indexOf(chain);
// Pool kinds: the USDC and OVER pools, and the ETH and BTC ones (HOUSE.otherPools).
const KIND = { usdc: 1, over: 2, eth: 3, btc: 4 };
const roundPool = (kind, chain) => '0xa' + KIND[kind] + String(idx(chain)).padStart(38, '0');
const defaultPool = (kind, chain) => '0xd' + KIND[kind] + String(idx(chain)).padStart(38, '0');
const proxyAdmin = (kind, chain) => '0xad' + KIND[kind] + String(idx(chain)).padStart(37, '0');
const ticket = (kind, chain, round, i) => '0xf' + KIND[kind] + String(idx(chain)) + String(round).padStart(3, '0') + String(i).padStart(34, '0');
const tokenSym = (chain, to) => {
  for (const asset of ['stable', 'eth', 'btc']) for (const [sym, [a, d]] of Object.entries((HOUSE.tokens[chain] || {})[asset] || {})) if (a === to) return { sym, decimals: d };
  return null;
};
const otherPoolKind = (chain, to) => { const p = (HOUSE.otherPools[chain] || []).find(x => lc(x.pool) === to); return p ? p.asset : null; };
export const GAME = chain => lc(Object.values(HOUSE.games[chain])[0]); // the first game on a chain (Dice)
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const ROUND = 57;
const word = n => '0x' + BigInt(n).toString(16).padStart(64, '0');
const units = (n, decimals) => word(BigInt(Math.round(n * 1e6)) * 10n ** BigInt(decimals - 6));

export function makeWorld(over = {}) {
  const w = {
    now: T0,
    revenuePerDay: 6000,
    buyback: t => 2300,              // daily buyback for the day starting at t
    transferLogs: [],
    autoBuy: true,                   // each full day's buyback lands in the Optimism buyback contract, at $0.18
    treasuryStable: 2_450_000,
    poolUsdc: { optimism: 173_000, arbitrum: 186_000, base: 144_000 },
    overPool: { optimism: 233_000, arbitrum: 217_000, base: 295_000 },
    supply: { ethereum: 69_420_000, optimism: 26_170_173, arbitrum: 4_749_427, base: 7_453_454 },
    locked: 38_373_054,
    dead: 15_486_938,
    wallets: { ethereum: { [SAFE]: 13_362_150, [TRE]: 1_250_000 }, optimism: { [TRE]: 374_394 }, arbitrum: { [TRE]: 362_273 }, base: { [TRE]: 305_500 } },
    proposals: [
      { id: '0xp265', title: 'OIP-265: Wind down public liquidity provision', created: T0 - 150 * DAY, start: T0 - 150 * DAY, end: T0 - 146 * DAY, state: 'closed', choices: ['For', 'Against'], scores: [4, 0], scores_total: 4, votes: 4, symbol: 'TC-NFT', strategies: [{ name: 'erc20-balance-of' }] },
      { id: '0xp263', title: 'OIP-263: Dissolve council', created: T0 - 170 * DAY, start: T0 - 170 * DAY, end: T0 - 165 * DAY, state: 'closed', choices: ['YES', 'NO'], scores: [5, 0], scores_total: 5, votes: 5, symbol: 'TC-NFT', strategies: [{ name: 'erc20-balance-of' }] }
    ],
    impl: (kind, chain) => '0x' + KIND[kind] + 'a' + '0'.repeat(38),  // pool code (EIP-1967 implementation)
    adminOwner: '0xef2b0a2ffcdcd3b53d81800d19a543136f26a6b8',
    defaultUsdc: 50_000,             // per chain, in the default pool (round 1)
    defaultBets: 1234,               // bets listed in the default round, all settled
    blockscoutKey: 'proapi_test_secret',
    openBets: [{ held: 1_000, stake: 300 }, { held: 500, stake: 100 }, { held: 0, stake: 50 }], // current round, per chain and kind
    // The rest of the house's money: balances by chain, holder and token symbol (ETH = native).
    houseBal: {
      ethereum: { [SAFE]: { USDC: 1_100_000, USDT: 700_000, ETH: 250 } },
      optimism: { [TRE]: { USDC: 100_000, ETH: 5, WETH: 2 } },
      arbitrum: { [TRE]: { USDC: 220_000, WBTC: 0.3 } },
      base: { [TRE]: { USDC: 180_000, ETH: 5 } }
    },
    gameBal: { USDC: 4_000, WETH: 1 },       // in the first game on each L2
    gameOver: 10_000,                         // OVER in that game, per L2
    otherPool: { eth: 50, btc: 0.5 },         // current round, per pool
    otherDefault: { eth: 15, btc: 0.2 },      // default round, per pool
    otherBets: [{ held: 0.5, stake: 0.1 }, { held: 0, stake: 0.05 }],
    prices: { eth: 1700, btc: 60_000 },
    // Who controls what: Safe multisigs (signers and threshold), contracts' owner(), and the
    // upgrade key (EIP-1967 admin) of proxies that have no owner() of their own.
    safes: {
      ethereum: { [SAFE]: { signers: SIGNERS.slice(0, 3), threshold: 2 } },
      ...Object.fromEntries(['optimism', 'arbitrum', 'base'].map(c => [c, { '0xef2b0a2ffcdcd3b53d81800d19a543136f26a6b8': { signers: [SIGNERS[0], SIGNERS[1], SIGNERS[3]], threshold: 2 } }]))
    },
    balAt: null,                     // (chain, holder, block) => balances at an earlier block, or null for today's
    owned: {},                       // { chain: { contract: owner } }
    upgradeKeys: {},                 // { chain: { proxy: admin } }
    fail: new Set(),                 // e.g. 'buybacks', 'revenue-empty', 'revenue-stale', 'gov-empty', 'pool-usdc', 'bridge'
    issues: [],                      // what the job posted to GitHub
    ...over
  };

  const day0 = () => Math.floor(w.now / DAY) * DAY; // today, still in progress
  const days = n => Array.from({ length: n }, (_, i) => day0() - (n - 1 - i) * DAY);
  const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  const rpc = result => json({ jsonrpc: '2.0', id: 1, result });

  const baseBlock = 10_000;
  const height = seconds => baseBlock + Math.floor((seconds - T0) / DAY * 100);
  const hash = n => word(n);
  const tx = (c, day) => hash((idx(c) + 1) * 10_000 + day * 10);
  const transferTopic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const buybackTopic = '0x8e8412cac6b961b95ef832e2bac486977bbd29eb9725f9eddd97f3380c31f649';
  const addressTopic = a => word(BigInt(a));
  function log(c, block, txHash, logIndex, address, topics, data) {
    return { address, topics, data, transactionHash: txHash, blockHash: hash(block), transactionIndex: '0x0', removed: false,
      blockNumber: '0x' + block.toString(16), logIndex: '0x' + logIndex.toString(16) };
  }
  w.transfer = (c, day, from, to, amount) => {
    const block = baseBlock + day * 100;
    w.transferLogs.push({ c, log: log(c, block, tx(c, day), w.transferLogs.length, lc(OVER.tokens[c]),
      [transferTopic, addressTopic(from), addressTopic(to)], units(amount, 18)) });
  };
  function logs(c) {
    const result = w.transferLogs.filter(t => t.c === c).map(t => t.log);
    if (!w.autoBuy || c !== 'optimism') return result;
    for (let day = 1; day <= Math.floor((w.now - T0) / DAY); day++) {
      const dollars = w.buyback(Math.floor(T0 / DAY) * DAY + (day - 1) * DAY);
      if (!dollars) continue;
      const box = OVER.buybackContracts[c], pool = '0x' + '9'.repeat(40);
      const block = baseBlock + day * 100, txHash = hash(5_000_000 + day);
      const amount = units(dollars / 0.18, 18);
      result.push(log(c, block, txHash, 0, OVER.tokens[c], [transferTopic, addressTopic(pool), addressTopic(box)], amount),
        log(c, block, txHash, 1, box, [buybackTopic], units(dollars, 6) + amount.slice(2)));
    }
    return result;
  }
  function match(filter, l) {
    const choices = a => Array.isArray(a) ? a : [a];
    return Number(l.blockNumber) >= Number(filter.fromBlock) && Number(l.blockNumber) <= Number(filter.toBlock)
      && (!filter.address || choices(filter.address).map(lc).includes(l.address.toLowerCase()))
      && (filter.topics || []).every((t, i) => t == null || choices(t).map(lc).includes(l.topics[i]?.toLowerCase()));
  }

  w.fetch = async (url, opts = {}) => {
    url = String(url);
    const method = opts.method || 'GET';
    if (url.includes('dataType=dailyRevenue')) {
      if (w.fail.has('revenue-empty')) return json({ totalDataChart: [] });
      const ds = w.fail.has('revenue-stale') ? days(200).slice(0, -5) : days(200);
      return json({ totalDataChart: ds.map(t => [t, w.revenuePerDay]) });
    }
    if (url.includes('dataType=dailyHoldersRevenue')) {
      if (w.fail.has('buybacks')) return new Response('down', { status: 503 });
      return json({ totalDataChart: days(200).map(t => [t, w.buyback(t)]) });
    }
    if (url.includes('/treasury/overtime')) {
      return json({
        mcap: 9_600_000,
        chainTvls: {
          Ethereum: { tvl: [], tokensInUsd: days(200).map(t => ({ date: t, tokens: { USDC: w.treasuryStable, WETH: 500_000, OVER: 2_600_000 } })) },
          'Ethereum-OwnTokens': { tvl: [], tokensInUsd: [] },
          OwnTokens: { tvl: days(200).map(t => ({ date: t, totalLiquidityUSD: 8_600_000 })), tokensInUsd: [{ date: day0(), tokens: { THALES: 8_600_000 } }] }
        }
      });
    }
    if (url.includes('coins.llama.fi')) {
      if (w.fail.has('prices')) return new Response('down', { status: 503 });
      return json({ coins: { 'coingecko:ethereum': { price: w.prices.eth }, 'coingecko:bitcoin': { price: w.prices.btc } } });
    }
    if (url.includes('coingecko')) return json({ overtime: { usd: 0.18, usd_market_cap: 9_700_000, usd_24h_change: 1.2 } });
    if (url.includes('api.blockscout.com')) {
      const auth = (opts.headers || {}).authorization || '';
      if (auth !== `Bearer ${w.blockscoutKey}`) return new Response('unauthorized', { status: 401 });
      if (w.fail.has('blockscout-keyed')) return new Response('down', { status: 503 });
      return json({ items: [{ address: { hash: '0x' + '6'.repeat(40), name: null, is_contract: false }, value: String(250_000n * 10n ** 18n) }] });
    }
    if (url.includes('blockscout')) {
      if (!url.includes('eth.blockscout')) return new Response('forbidden', { status: 403 });
      return json({ items: [{ address: { hash: BRIDGE, name: 'LockReleaseTokenPool', is_contract: true }, value: String(BigInt(w.locked) * 10n ** 18n) }] });
    }
    if (url.includes('dexscreener')) {
      return json({ pairs: [
        { chainId: 'optimism', dexId: 'uniswap', labels: ['v3'], pairAddress: '0xp1', baseToken: { address: OVER.tokens.optimism, symbol: 'OVER' }, quoteToken: { address: '0xusdc', symbol: 'USDC' }, liquidity: { usd: 120_000 }, volume: { h24: 5000 } },
        { chainId: 'base', dexId: 'aerodrome', labels: [], pairAddress: '0xp2', baseToken: { address: '0xweth', symbol: 'WETH' }, quoteToken: { address: OVER.tokens.base, symbol: 'OVER' }, liquidity: { usd: 30_000 }, volume: { h24: 400 } }
      ] });
    }
    if (url.includes('snapshot.org')) return json({ data: { proposals: w.fail.has('gov-empty') ? [] : w.proposals } });
    if (url.includes('api.github.com')) {
      if (method === 'GET') return json(w.issues.filter(i => i.state === 'open'));
      const body = JSON.parse(opts.body || '{}');
      if (url.endsWith('/issues')) { const issue = { number: w.issues.length + 1, state: 'open', ...body }; w.issues.push(issue); return json(issue, 201); }
      if (method === 'PATCH') { const n = Number(url.split('/').pop()); const i = w.issues.find(x => x.number === n); if (i) i.state = body.state; return json(i || {}); }
      return json({}, 201);
    }
    if (method === 'POST' && opts.body) {
      const req = JSON.parse(opts.body);
      const c = chainOf(url);
      if (req.method === 'eth_getBlockByNumber') {
        const tag = req.params[0];
        const n = tag === 'finalized' ? height(w.now) : Number(tag);
        return rpc({ number: '0x' + n.toString(16), hash: hash(n), timestamp: '0x' + Math.round(T0 + (n - baseBlock) * DAY / 100).toString(16) });
      }
      if (req.method === 'eth_getLogs') {
        if (w.fail.has('logs-' + c)) return json({ error: { message: 'logs unavailable' } });
        return rpc(logs(c).filter(l => match(req.params[0], l)));
      }
      if (req.method === 'eth_call' || req.method === 'eth_getStorageAt') return chain(req, url);
    }
    return new Response(`not faked: ${url}`, { status: 404 });
  };

  function chainOf(url) {
    return url.includes('optimism') ? 'optimism' : url.includes('arb') ? 'arbitrum' : url.includes('base') ? 'base' : 'ethereum';
  }

  // Answers one call; returns a 32-byte hex result, or throws to stand for a revert.
  let at = 'latest';                 // the block the call being answered asked for
  const houseBalOf = (c, who) => (w.balAt && w.balAt(c, who, at === 'latest' ? null : Number(at))) || (w.houseBal[c] || {})[who] || {};
  function answer(c, to, data) {
    to = lc(to);
    const safe = (w.safes[c] || {})[to];
    if (safe && w.fail.has('signers')) throw new Error('execution reverted');
    if (safe && data === '0xa0e67e2b') return word(32) + word(safe.signers.length).slice(2) + safe.signers.map(a => a.slice(2).padStart(64, '0')).join('');
    if (safe && data === '0xe75235b8') return word(safe.threshold);
    if (data === '0x8da5cb5b' && (w.owned[c] || {})[to]) {
      if (w.fail.has('owners')) throw new Error('execution reverted');
      return '0x' + w.owned[c][to].slice(2).padStart(64, '0');
    }
    const kindOf = a => (lc(OVER.bettingPools[c] ? OVER.bettingPools[c].pool : '') === a ? 'usdc' : lc(OVER.overPools[c] || '') === a ? 'over' : otherPoolKind(c, a));
    const kind = kindOf(to);
    const other = kind === 'eth' || kind === 'btc';
    const bets = other ? w.otherBets : w.openBets;
    if (kind) {
      if (kind === 'usdc' && w.fail.has('pool-usdc')) throw new Error('execution reverted');
      const arg = (n = 0) => BigInt('0x' + data.slice(10 + n * 64, 74 + n * 64));
      if (data === '0x146ca531') return word(ROUND);
      if (data.startsWith('0x4651f080')) {
        const r = Number(arg());
        const a = r === ROUND ? roundPool(kind, c) : r === 1 ? defaultPool(kind, c) : '0x0';
        return '0x' + a.slice(2).padStart(64, '0');
      }
      if (data.startsWith('0x145dee7d')) { const r = Number(arg()); return word(r === ROUND ? bets.length : r === 1 ? w.defaultBets : 0); }
      if (data.startsWith('0x03d868db')) return '0x' + ticket(kind, c, Number(arg(0)), Number(arg(1))).slice(2).padStart(64, '0');
    }
    const decOf = { usdc: 6, over: 18, eth: 18, btc: 8 };
    for (const kind of Object.keys(KIND)) {
      if (to === proxyAdmin(kind, c) && data === '0x8da5cb5b') return '0x' + w.adminOwner.slice(2).padStart(64, '0');
      const list = kind === 'eth' || kind === 'btc' ? w.otherBets : w.openBets;
      const i = list.findIndex((_, k) => ticket(kind, c, ROUND, k) === to);
      if (i >= 0 && data === '0xd165dac2') return units(list[i].stake, decOf[kind]);
    }
    const who = '0x' + data.slice(-40);
    const held = kind => { const list = kind === 'eth' || kind === 'btc' ? w.otherBets : w.openBets; const i = list.findIndex((_, k) => ticket(kind, c, ROUND, k) === who); return i >= 0 ? list[i].held : null; };
    if (to === MULTICALL3 && data.startsWith('0x4d2301cc')) return units(houseBalOf(c, who).ETH || 0, 18);
    const game = c !== 'ethereum' && who === GAME(c);
    if (game && w.fail.has('game')) throw new Error('execution reverted');
    if (OVER.bettingPools[c] && to === lc(OVER.bettingPools[c].usdc)) {
      if (who === roundPool('usdc', c)) return units(w.poolUsdc[c], 6);
      if (who === defaultPool('usdc', c)) return units(w.defaultUsdc, 6);
      if (held('usdc') != null) return units(held('usdc'), 6);
    }
    const tk = tokenSym(c, to);
    if (tk) {
      for (const p of HOUSE.otherPools[c] || []) {
        if (p.token !== tk.sym) continue;
        if (who === roundPool(p.asset, c)) return units(w.otherPool[p.asset], tk.decimals);
        if (who === defaultPool(p.asset, c)) return units(w.otherDefault[p.asset], tk.decimals);
        if (held(p.asset) != null) return units(held(p.asset), tk.decimals);
      }
      if (game) return units(w.gameBal[tk.sym] || 0, tk.decimals);
      return units(houseBalOf(c, who)[tk.sym] || 0, tk.decimals);
    }
    if (to === lc(OVER.tokens[c])) {
      if (data === '0x18160ddd') return units(w.supply[c], 18);
      if (who === OVER.buybackContracts[c] && w.fail.has('buyback-inventory-' + c)) throw new Error('inventory balance unavailable');
      if (who === OVER.swapContracts[c] && w.fail.has('swap')) throw new Error('swap contract balance unavailable');
      if (c === 'optimism' && who === OVER.buybackContracts.optimism && w.autoBuy) {
        let balance = BigInt(units((w.wallets[c] || {})[who] || 0, 18));
        for (let d = Math.floor(T0 / DAY) * DAY; d < Math.floor(w.now / DAY) * DAY; d += DAY) balance += BigInt(units(w.buyback(d) / 0.18, 18));
        return word(balance);
      }
      if (who === roundPool('over', c)) return units(w.overPool[c], 18);
      if (who === defaultPool('over', c)) return units(10_000, 18);
      if (held('over') != null) return units(held('over'), 18);
      if (c === 'ethereum' && who === BRIDGE) return units(w.locked + (w.fail.has('bridge') ? 1_000_000 : 0), 18);
      if (c === 'ethereum' && who === lc(DEAD[1])) return units(w.dead, 18);
      if (game) return units(w.gameOver, 18);
      return units((w.wallets[c] || {})[who] || 0, 18);
    }
    throw new Error(`unknown call to ${to}`);
  }

  function chain(req, url) {
    const c = chainOf(url);
    const fail = message => json({ jsonrpc: '2.0', id: 1, error: { message } });
    if (req.method === 'eth_getStorageAt') {
      if (w.fail.has('contracts')) return fail('storage read failed');
      const [addr, slot] = req.params;
      for (const kind of Object.keys(KIND)) {
        const proxy = kind === 'usdc' ? lc((OVER.bettingPools[c] || {}).pool || '') : kind === 'over' ? lc(OVER.overPools[c] || '') : null;
        if (proxy ? lc(addr) !== proxy : otherPoolKind(c, lc(addr)) !== kind) continue;
        const a = slot === IMPL_SLOT ? w.impl(kind, c) : slot === ADMIN_SLOT ? proxyAdmin(kind, c) : '0x0';
        return rpc('0x' + a.slice(2).padStart(64, '0'));
      }
      const key = slot === ADMIN_SLOT && (w.upgradeKeys[c] || {})[lc(addr)];
      return rpc(key ? '0x' + key.slice(2).padStart(64, '0') : word(0));
    }
    const { to, data } = req.params[0];
    at = req.params[1] || 'latest';
    if (w.fail.has('archive') && at !== 'latest' && Number(at) < height(w.now)) return fail('missing trie node');
    if (lc(to) === MULTICALL3) {
      return rpc(encodeAggregate3Results(decodeAggregate3Calls(data).map(call => {
        try { return { success: true, data: answer(c, call.to, call.data) }; } catch { return { success: false, data: '0x' }; }
      })));
    }
    try { return rpc(answer(c, to, data)); } catch (e) { return fail(e.message); }
  }

  return w;
}

// Runs the job once in the world's current state; dayOffset moves the clock from T0.
export async function runDay(w, outDir, dayOffset = 0) {
  w.now = T0 + dayOffset * DAY;
  return run({
    now: w.now,
    fetchImpl: w.fetch,
    env: { GITHUB_TOKEN: 'test', GITHUB_REPOSITORY: 'me/overwatch', ...(w.env || {}) },
    outDir,
    retryDelay: 0,
    log: () => {},
    logError: () => {}
  });
}

export const tempDir = () => mkdtemp(path.join(tmpdir(), 'overwatch-'));
// Wallets that joined the bankroll later: the treasury Safes on Arbitrum and Optimism, and the admin multisig on each L2.
const later = (chain, admin) => HOUSE.walletsLater.find(w => w.chain === chain && !!w.admin === admin).address;
export const ADDR = {
  SAFE, TRE, SIGNERS, ARB_SAFE: later('arbitrum', false), OP_SAFE: later('optimism', false),
  ADMIN: { optimism: later('optimism', true), arbitrum: later('arbitrum', true), base: later('base', true) }
};
