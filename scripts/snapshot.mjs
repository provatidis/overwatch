// Daily snapshot for OVER watch. Runs in GitHub Actions on Node 20+ with no dependencies.
// Writes the snapshot, its full history and the browser's compact history, then opens or closes GitHub issues
// when a thesis check changes state or a new governance vote appears.
//
// Env: GITHUB_TOKEN + GITHUB_REPOSITORY to send alerts, OUT_DIR to write somewhere else,
// NO_ALERTS=1 to skip alerts. Tests call run() with a fake fetch, clock and output folder.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { OVER, HOUSE, DEAD, LOCKED_NAME, HOLDER_VALUE, THRESHOLDS, CHAIN_NAMES, BANK, treasuryFor, bankWallets } from '../lib/config.js';
import { dailySeries, sumWindow, parseTreasury, treasuryToRows, readingsFromHistory, overReadingsFromHistory, snapshotDays, computeStats, computeChecks, computeFlows, voterGroup, GRADE, RANK, DAY } from '../lib/metrics.js';
import { money, tokens, fmtDate, ok } from '../lib/format.js';
import { collectFlowReserves } from '../lib/flow-reserves.js';
import { browserHistory } from '../lib/browser-history.js';
import { supplyAccounting } from '../lib/burn-comparison.js';
import { houseEvidenceMarkdown } from '../lib/house-evidence.js';
import { MULTICALL3, encodeAggregate3, decodeAggregate3 } from '../lib/multicall.js';
import { baseDiscoveryUrl, baseHolders } from '../lib/base-holders.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE_URL = 'https://overwatch.day/';
const UA = 'overwatch-snapshot (+https://github.com/provatidis/overwatch)';
// Per-run context, so tests can swap the network, environment and logging.
let ctx = { fetch: (...a) => globalThis.fetch(...a), env: process.env, errors: [], retryDelay: 1500, log: console.log, logError: console.error };

const RPCS = {
  ethereum: ['https://ethereum-rpc.publicnode.com', 'https://gateway.tenderly.co/public/mainnet', 'https://eth.api.pocket.network', 'https://eth.llamarpc.com'],
  optimism: ['https://optimism-rpc.publicnode.com', 'https://mainnet.optimism.io', 'https://gateway.tenderly.co/public/optimism'],
  arbitrum: ['https://gateway.tenderly.co/public/arbitrum', 'https://arb1.arbitrum.io/rpc', 'https://arbitrum-one.public.blastapi.io', 'https://arbitrum-one-rpc.publicnode.com'],
  base:     ['https://base-rpc.publicnode.com', 'https://base.api.pocket.network', 'https://mainnet.base.org']
};
// Providers that serve state at blocks weeks old, tried first (once each) when an earlier
// row is being filled in. Several of the everyday ones refuse such reads.
const OLD_STATE = {
  optimism: ['https://gateway.tenderly.co/public/optimism', 'https://mainnet.optimism.io'],
  arbitrum: ['https://arbitrum-one.public.blastapi.io', 'https://gateway.tenderly.co/public/arbitrum'],
  base: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org']
};
const LOG_PROVIDERS = {
  ethereum: ['https://gateway.tenderly.co/public/mainnet', 'https://eth.api.pocket.network'],
  optimism: ['https://gateway.tenderly.co/public/optimism']
};
const BLOCKSCOUT = {
  ethereum: 'https://eth.blockscout.com',
  optimism: 'https://optimism.blockscout.com',
  arbitrum: 'https://arbitrum.blockscout.com',
  base:     'https://base.blockscout.com'
};

const EXPLORER_ADDR = {
  ethereum: 'https://etherscan.io/address/',
  optimism: 'https://optimistic.etherscan.io/address/',
  arbitrum: 'https://arbiscan.io/address/',
  base: 'https://basescan.org/address/'
};

const sleep = ms => ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();

async function getJSON(url, opts = {}, tries = 3, timeoutMs = 60_000) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await ctx.fetch(url, {
        ...opts,
        headers: { 'user-agent': UA, accept: 'application/json', ...(opts.headers || {}) },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
      return await res.json();
    } catch (e) {
      last = e;
      if (i < tries - 1) await sleep(ctx.retryDelay * (i + 1));
    }
  }
  throw last;
}

async function step(name, fn) {
  try { return await fn(); }
  catch (e) { ctx.errors.push(`${name}: ${e.message}`); ctx.logError(`[${name}]`, e.message); return null; }
}

// A reply can succeed and still be wrong: empty, cut short, or stuck on an old day. Anything that
// looks like that is treated as a failed read, so the last good copy is kept instead.
function checkSeries(name, rows, prevRows, now) {
  if (!Array.isArray(rows) || rows.length < 30) throw new Error(`only ${rows ? rows.length : 0} days returned`);
  if (Array.isArray(prevRows) && prevRows.length && rows.length < prevRows.length * 0.95) {
    throw new Error(`${rows.length} days returned, down from ${prevRows.length}`);
  }
  const lastT = rows[rows.length - 1][0] ?? rows[rows.length - 1].t;
  if (now - lastT > 3 * DAY) throw new Error(`newest day is ${fmtDate(lastT)}`);
  return rows;
}

// ---------- Onchain reads ----------
export async function rpcRaw(chain, method, params, { tries, timeoutMs, timedOut, archive, decode } = {}) {
  // Historical replays supply their own archive providers.
  if (ctx.rpc) {
    const result = await ctx.rpc(chain, method, params);
    return decode ? decode(result) : result;
  }
  let last, rangeError;
  const urls = method === 'eth_getLogs' ? [...(LOG_PROVIDERS[chain] || []), ...RPCS[chain]] : (ctx.old || archive) ? [...(OLD_STATE[chain] || []), ...RPCS[chain]] : RPCS[chain];
  for (const url of new Set(urls)) {
    if (timedOut?.has(url)) continue;
    try {
      const j = await getJSON(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
      }, tries ?? (ctx.old ? 1 : 2), timeoutMs);
      if (j.error) throw new Error(j.error.message || 'RPC error');
      if (!j.result || j.result === '0x') throw new Error('empty RPC result');
      // Validation belongs here so a successful but unusable response
      // still gives the next provider a chance.
      return decode ? decode(j.result) : j.result;
    } catch (e) {
      last = e;
      if (e.name === 'TimeoutError') timedOut?.add(url);
      if (method === 'eth_getLogs' && /block.{0,24}(range|limit)|range|too many|too large|response size/i.test(e.message)) rangeError = e;
    }
  }
  throw rangeError || last || new Error(`No responsive ${chain} RPC`);
}
const chains = Object.keys(OVER.tokens);
const DEF = 6;   // the current definition of the history row's figures; see the row in main()
function blockTag(chain) {
  const number = ctx.blocks?.[chain]?.number;
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(chain + ': no verified block');
  return '0x' + number.toString(16);
}

function parseHeader(chain, b) {
  if (!/^0x[0-9a-f]+$/i.test(b?.number) || !/^0x[0-9a-f]{64}$/i.test(b.hash) || !/^0x[0-9a-f]+$/i.test(b.timestamp)) {
    throw new Error(`${chain}: incomplete block header`);
  }
  const number = Number(b.number), timestamp = Number(b.timestamp);
  if (!Number.isSafeInteger(number) || !Number.isSafeInteger(timestamp) || /^0x0+$/.test(b.hash)) {
    throw new Error(chain + ': invalid block header');
  }
  return { number, hash: b.hash.toLowerCase(), timestamp };
}
async function readHeader(chain, tag, rpc = rpcRaw) {
  return parseHeader(chain, await rpc(chain, 'eth_getBlockByNumber', [tag, false]));
}
async function finalizedBlocks(now) {
  const entries = await Promise.allSettled(chains.map(async chain => {
    const header = await rpcRaw(chain, 'eth_getBlockByNumber', ['finalized', false], {
      tries: 1, timeoutMs: 10000,
      decode(raw) {
        const block = parseHeader(chain, raw);
        if (now - block.timestamp > 3600 || block.timestamp > now + 60) {
          throw new Error('outdated finalized block');
        }
        return block;
      }
    });
    return [chain, header];
  }));
  const failures = entries.flatMap((e, i) => e.status === 'rejected' ? [chains[i] + ': ' + e.reason.message] : []);
  if (failures.length) throw new Error(failures.join(', '));
  return Object.fromEntries(entries.map(e => e.value));
}
const ethCall = async (chain, to, data) => BigInt(await rpcRaw(chain, 'eth_call', [{ to, data }, blockTag(chain)]));
const storageAt = async (chain, address, slot) => BigInt(await rpcRaw(chain, 'eth_getStorageAt', [address, slot, blockTag(chain)]));

// Many reads in a few requests through Multicall3. A call that fails comes back as null.
// Many reads in a few requests through Multicall3, four batches at a time. A call that fails
// comes back as null; a batch whose reply doesn't match what was asked fails the whole read.
async function readMany(chain, calls, size = 300, parallel = 4) {
  const batches = [];
  for (let i = 0; i < calls.length; i += size) batches.push(calls.slice(i, i + size));
  const results = new Array(batches.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, batches.length) }, async () => {
    while (next < batches.length) {
      const k = next++;
      const raw = await rpcRaw(chain, 'eth_call', [{ to: MULTICALL3, data: encodeAggregate3(batches[k]) }, blockTag(chain)]);
      const decoded = decodeAggregate3(raw);
      if (decoded.length !== batches[k].length) throw new Error(`batch reply had ${decoded.length} results for ${batches[k].length} calls`);
      results[k] = decoded.map(r => (r.success && r.data.length >= 66 ? BigInt(r.data.slice(0, 66)) : null));
    }
  }));
  return results.flat();
}

const UNIT = 10n ** BigInt(OVER.decimals - 6);
const toTokens = big => Number(big / UNIT) / 1e6;
const totalSupply = (chain, token) => ethCall(chain, token, '0x18160ddd').then(toTokens);
const balanceOf = (chain, token, who) =>
  ethCall(chain, token, '0x70a08231' + who.toLowerCase().replace(/^0x/, '').padStart(64, '0')).then(toTokens);

// Top holders come from Blockscout. Its public explorers block scripts more and more, so with a
// BLOCKSCOUT_API_KEY (free at dev.blockscout.com) the job uses Blockscout's keyed API first and the
// public explorer second. The key goes in a header and is scrubbed from any error message.
const CHAIN_ID = { ethereum: 1, optimism: 10, arbitrum: 42161, base: 8453 };
async function topHolders(chain, token) {
  const key = ctx.env.BLOCKSCOUT_API_KEY;
  const path = `/api/v2/tokens/${token}/holders`;
  const scrub = m => (key ? String(m).split(key).join('***') : String(m));
  let j = null, keyed = null;
  if (key) {
    try { j = await getJSON(`https://api.blockscout.com/${CHAIN_ID[chain]}${path}`, { headers: { authorization: `Bearer ${key}` } }, 2); }
    catch (e) { keyed = `keyed API: ${scrub(e.message)}`; }
  }
  if (!j) {
    try { j = await getJSON(`${BLOCKSCOUT[chain]}${path}`, {}, 2); }
    catch (e) { throw new Error([keyed, `public explorer: ${scrub(e.message)}`].filter(Boolean).join('; ')); }
  }
  return (j.items || []).slice(0, 15).map(h => {
    const a = h.address || {};
    const impl = Array.isArray(a.implementations) && a.implementations[0] ? a.implementations[0].name : null;
    return { address: (a.hash || '').toLowerCase(), name: a.name || impl || null, contract: !!a.is_contract, tokens: toTokens(BigInt(h.value || '0')) };
  });
}

// Every read must succeed: a failed balance read must never count as zero, or a missing bridge
// balance would show tens of millions of extra OVER in circulation.
async function supplySnapshot({ discoverHolders = true, def } = {}) {
  const chains = {};
  const lower = s => s.toLowerCase();
  const treasurySet = [...new Set(treasuryFor(def).map(lower))];
  for (const [chain, token] of Object.entries(OVER.tokens)) {
    const c = { total: await totalSupply(chain, token), dead: 0, locked: 0, treasury: 0, treasuryBy: {}, lockedBy: [], holders: null };
    for (const d of DEAD) c.dead += await balanceOf(chain, token, d);
    for (const t of treasurySet) {
      const bal = await balanceOf(chain, token, t);
      c.treasuryBy[t] = bal;
      c.treasury += bal;
    }
    // Holders are needed on Ethereum to find the bridge pool; elsewhere they're a bonus.
    if (discoverHolders) c.holders = chain === 'ethereum'
      ? await step(`holders ${chain}`, () => topHolders(chain, token))
      : await topHolders(chain, token).catch(e => { c.holdersError = e.message; return null; });
    const lockedAddrs = new Set((OVER.locked[chain] || []).map(lower));
    for (const h of c.holders || []) if (h.contract && h.name && LOCKED_NAME.test(h.name)) lockedAddrs.add(h.address);
    for (const a of lockedAddrs) {
      const bal = await balanceOf(chain, token, a);
      c.locked += bal;
      c.lockedBy.push({ address: a, tokens: bal });
    }
    chains[chain] = c;
  }
  const treasury = Object.values(chains).reduce((s, c) => s + c.treasury, 0);
  return { ...supplyAccounting(chains), treasury, chains };
}

async function buybackInventorySnapshot() {
  const entries = await Promise.all(Object.entries(OVER.buybackContracts).map(async ([chain, address]) => {
    const amount = await ethCall(chain, OVER.tokens[chain], SEL.balanceOf + addrWord(address));
    return [chain, amount.toString()];
  }));
  return { raw: Object.fromEntries(entries), total: entries.reduce((n, [, raw]) => n + toTokens(BigInt(raw)), 0) };
}

// OVER waiting in the THALES-to-OVER swap contracts. Overtime's multisigs own them and the
// treasury tops them up, so it is the house's until a THALES holder swaps.
async function swapSnapshot() {
  const entries = await Promise.all(Object.entries(OVER.swapContracts).map(async ([chain, address]) =>
    [chain, toTokens(await ethCall(chain, OVER.tokens[chain], SEL.balanceOf + addrWord(address)))]));
  return { total: entries.reduce((n, [, amount]) => n + amount, 0), chains: Object.fromEntries(entries) };
}

// Idle USDC in each chain's sportsbook liquidity pool: the current round's pool contract.
async function poolSnapshot() {
  const out = { chains: {}, total: 0 };
  for (const [chain, cfg] of Object.entries(OVER.bettingPools)) {
    const round = await ethCall(chain, cfg.pool, '0x146ca531');
    const roundPool = '0x' + (await ethCall(chain, cfg.pool, '0x4651f080' + round.toString(16).padStart(64, '0'))).toString(16).padStart(40, '0');
    if (/^0x0+$/.test(roundPool)) throw new Error(`${chain}: no pool contract for round ${round}`);
    const usdc = Number(await ethCall(chain, cfg.usdc, '0x70a08231' + roundPool.slice(2).padStart(64, '0'))) / 1e6;
    out.chains[chain] = { round: Number(round), roundPool, usdc: Math.round(usdc) };
    out.total += usdc;
  }
  if (!(out.total > 0) || out.total > 50e6) throw new Error(`pool total ${money(out.total)} looks wrong`);
  out.total = Math.round(out.total);
  return out;
}

// ---------- Betting-pool contracts ----------
const SEL = {
  round: '0x146ca531',             // round()
  roundPools: '0x4651f080',        // roundPools(uint256)
  ticketCount: '0x145dee7d',       // getNumberOfTradingTicketsPerRound(uint256)
  ticketAt: '0x03d868db',          // tradingTicketsPerRound(uint256,uint256)
  buyIn: '0xd165dac2',             // buyInAmount() on a ticket
  balanceOf: '0x70a08231',         // balanceOf(address)
  owner: '0x8da5cb5b'              // owner()
};
const word = n => BigInt(n).toString(16).padStart(64, '0');
const addrWord = a => a.toLowerCase().replace(/^0x/, '').padStart(64, '0');
const toAddr = big => '0x' + big.toString(16).padStart(40, '0').slice(-40);
const isZeroAddr = a => !a || /^0x0+$/.test(a);

// The pools are upgradeable proxies (EIP-1967). Their code and who can change it are read daily,
// so a change opens an issue.
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
async function contractWatch() {
  const targets = [
    ...Object.entries(OVER.bettingPools).map(([chain, cfg]) => ({ chain, kind: 'USDC pool', proxy: cfg.pool })),
    ...Object.entries(OVER.overPools).map(([chain, pool]) => ({ chain, kind: 'OVER pool', proxy: pool })),
    ...Object.entries(HOUSE.otherPools).flatMap(([chain, list]) => list.map(p => ({ chain, kind: `${p.asset.toUpperCase()} pool`, proxy: p.pool })))
  ];
  const out = [];
  for (const t of targets) {
    const implementation = toAddr(await storageAt(t.chain, t.proxy, IMPL_SLOT));
    const admin = toAddr(await storageAt(t.chain, t.proxy, ADMIN_SLOT));
    const adminOwner = isZeroAddr(admin) ? null : toAddr(await ethCall(t.chain, admin, SEL.owner));
    out.push({ ...t, proxy: t.proxy.toLowerCase(), implementation: isZeroAddr(implementation) ? null : implementation, admin: isZeroAddr(admin) ? null : admin, adminOwner });
  }
  return out;
}

// Keeps when each pool's code was first seen and last changed, across runs.
function carryContracts(prevList, list, now) {
  return list.map(c => {
    const p = (prevList || []).find(x => x.chain === c.chain && x.proxy === c.proxy);
    const firstSeen = p ? (p.firstSeen ?? p.since ?? now) : now;
    if (p && p.implementation === c.implementation) return { ...c, firstSeen, since: p.since ?? firstSeen, previous: p.previous ?? null };
    return { ...c, firstSeen, since: now, previous: p ? p.implementation : null };
  });
}

// Where the house's betting money sits: the current round's pool (what the pool reading counts),
// pools for later rounds, the default pool that takes futures and parlays spanning rounds (round 1),
// and money held by open bets in all of them. A bet's contract holds the bettor's stake plus the
// house's share until it settles, then pays out and empties, so an open bet is one with a balance.
// The default round's list goes back to launch and grows, so there's a ceiling on how many are read.
const ROUNDS_AHEAD = 6, MAX_TICKETS = 60000;
async function bettingCapital(chain, pool, token, decimals) {
  const scale = 10n ** BigInt(decimals - 6);
  const amount = b => (b == null ? null : Number(b / scale) / 1e6);
  const round = Number(await ethCall(chain, pool, SEL.round));
  const rounds = [1, ...Array.from({ length: ROUNDS_AHEAD + 1 }, (_, k) => round + k)];
  const addrs = await readMany(chain, rounds.map(r => ({ to: pool, data: SEL.roundPools + word(r) })));
  const counts = await readMany(chain, rounds.map(r => ({ to: pool, data: SEL.ticketCount + word(r) })));
  if (addrs.some(a => a == null)) throw new Error('a round pool address didn’t load');
  const pools = rounds.map((r, i) => ({ round: r, address: addrs[i] == null ? null : toAddr(addrs[i]), bets: counts[i] == null ? null : Number(counts[i]) }))
    .filter(p => !isZeroAddr(p.address));
  const bal = await readMany(chain, pools.map(p => ({ to: token, data: SEL.balanceOf + addrWord(p.address) })));
  if (bal.some(b => b == null)) throw new Error('a round pool balance didn’t load');
  pools.forEach((p, i) => { p.amount = amount(bal[i]); });

  const listed = pools.reduce((n, p) => n + (p.bets || 0), 0);
  if (pools.some(p => p.bets == null)) throw new Error('a round’s bet count didn’t load');
  if (listed > MAX_TICKETS) return { round, pools, open: { bets: listed, skipped: `more than ${MAX_TICKETS} bets listed` } };
  const refs = pools.flatMap(p => Array.from({ length: p.bets }, (_, i) => ({ round: p.round, i })));
  const tickets = await readMany(chain, refs.map(r => ({ to: pool, data: SEL.ticketAt + word(r.round) + word(r.i) })), 500);
  if (tickets.some(t => t == null)) throw new Error('some bet addresses didn’t load');
  const addrsT = tickets.map(toAddr);
  const held = await readMany(chain, addrsT.map(t => ({ to: token, data: SEL.balanceOf + addrWord(t) })), 500);
  if (held.some(b => b == null)) throw new Error('some bet balances didn’t load');
  const openIdx = held.map((b, i) => (b > 0n ? i : -1)).filter(i => i >= 0);
  const stakes = await readMany(chain, openIdx.map(i => ({ to: addrsT[i], data: SEL.buyIn })), 500);
  if (stakes.some(b => b == null)) throw new Error('some stakes didn’t load');
  const byRound = {};
  openIdx.forEach((i, k) => {
    const r = refs[i].round;
    const o = byRound[r] || (byRound[r] = { open: 0, held: 0n, stakes: 0n });
    o.open++; o.held += held[i]; o.stakes += stakes[k];
  });
  pools.forEach(p => {
    const o = byRound[p.round] || { open: 0, held: 0n, stakes: 0n };
    p.open = { bets: o.open, held: amount(o.held), stakes: amount(o.stakes) };
  });
  const sum = key => pools.reduce((s, p) => s + p.open[key], 0);
  return { round, pools, open: { bets: listed, open: sum('bets'), held: sum('held'), stakes: sum('stakes') } };
}

async function capitalSnapshot() {
  const out = { usdc: {}, over: {} };
  for (const [chain, cfg] of Object.entries(OVER.bettingPools)) {
    out.usdc[chain] = await bettingCapital(chain, cfg.pool, cfg.usdc, 6).catch(e => ({ error: e.message }));
  }
  for (const [chain, pool] of Object.entries(OVER.overPools)) {
    out.over[chain] = await bettingCapital(chain, pool, OVER.tokens[chain], OVER.decimals).catch(e => ({ error: e.message }));
  }
  const all = [...Object.values(out.usdc), ...Object.values(out.over)];
  if (all.every(c => c.error)) throw new Error(all[0].error);
  return out;
}

// One figure per currency for the house's betting money: what sits in every round's pool (current,
// later and default) plus the house's share of open bets (what they hold minus the bettors' stakes,
// which only become the house's if the bet loses). Null unless every chain was read in full.
function summarizeCurrency(chains) {
  if (!chains) return null;
  const out = { idle: 0, defaultPools: 0, onBets: 0, held: 0, stakes: 0, openBets: 0, chains: {} };
  for (const [c, v] of Object.entries(chains)) {
    if (!v || v.error || !v.open || v.open.skipped || !ok(v.open.held) || !ok(v.open.stakes)) return null;
    const idle = v.pools.reduce((a, p) => a + (p.amount || 0), 0);
    const dflt = (v.pools.find(p => p.round === 1) || {}).amount || 0;
    const onBets = Math.max(0, v.open.held - v.open.stakes);
    out.chains[c] = { idle: Math.round(idle), defaultPool: Math.round(dflt), onBets: Math.round(onBets), openBets: v.open.open };
    out.idle += idle; out.defaultPools += dflt; out.onBets += onBets; out.held += v.open.held; out.stakes += v.open.stakes; out.openBets += v.open.open;
  }
  for (const k of ['idle', 'defaultPools', 'onBets', 'held', 'stakes']) out[k] = Math.round(out[k]);
  out.total = out.idle + out.onBets;
  return out;
}
function summarizeCapital(capital) {
  const usdc = summarizeCurrency(capital?.usdc), over = summarizeCurrency(capital?.over);
  return usdc && over ? { usdc, over } : null;
}

// The rest of the house's money, in coins: the treasury wallets' stablecoins, ETH (native and
// wrapped) and BTC on all four chains (bankWallets: the two treasury wallets everywhere, plus
// treasury multisigs found later on their own chain); the same coins in Overtime's admin
// multisigs; the casino games' and Speed Markets' bankrolls (their OVER too); and the sportsbook
// pools in ETH and BTC (every round, plus the house's share of open bets).
// Every balance must load, or the whole reading fails and the last good one is kept.
const ETH_BALANCE = '0x4d2301cc'; // Multicall3 getEthBalance(address)
const ASSETS = ['stable', 'eth', 'btc'];
const blank = () => ({ stable: 0, eth: 0, btc: 0, over: 0 });
async function houseSnapshot() {
  const out = { wallets: { ...blank(), chains: {} }, admin: { ...blank(), chains: {} }, games: { ...blank(), chains: {} }, pools: { eth: 0, btc: 0, chains: {} } };
  for (const [chain, tk] of Object.entries(HOUSE.tokens)) {
    const holders = [
      ...bankWallets(chain).map(w => ({ group: w.group, address: w.address.toLowerCase() })),
      ...Object.entries(HOUSE.games[chain] || {}).map(([name, a]) => ({ group: 'games', name, address: a.toLowerCase() }))
    ];
    const calls = [], refs = [];
    for (const h of holders) {
      calls.push({ to: MULTICALL3, data: ETH_BALANCE + addrWord(h.address) }); refs.push({ h, asset: 'eth', decimals: 18 });
      for (const asset of ASSETS) for (const [, [token, decimals]] of Object.entries(tk[asset] || {})) {
        calls.push({ to: token, data: SEL.balanceOf + addrWord(h.address) }); refs.push({ h, asset, decimals });
      }
      if (h.group === 'games') { calls.push({ to: OVER.tokens[chain], data: SEL.balanceOf + addrWord(h.address) }); refs.push({ h, asset: 'over', decimals: OVER.decimals }); }
    }
    const vals = await readMany(chain, calls);
    if (vals.some(v => v == null)) throw new Error(`a balance on ${CHAIN_NAMES[chain] || chain} didn’t load`);
    vals.forEach((v, i) => {
      const { h, asset, decimals } = refs[i];
      const amt = Number(v / 10n ** BigInt(decimals - 6)) / 1e6;
      const g = out[h.group], c = (g.chains[chain] ||= blank());
      g[asset] += amt; c[asset] += amt;
    });
  }
  for (const [chain, list] of Object.entries(HOUSE.otherPools)) {
    for (const p of list) {
      const [token, decimals] = HOUSE.tokens[chain][p.asset][p.token];
      const c = await bettingCapital(chain, p.pool, token, decimals);
      if (c.open.skipped) throw new Error(`${CHAIN_NAMES[chain] || chain} ${p.token} pool: ${c.open.skipped}`);
      const idle = c.pools.reduce((a, x) => a + (x.amount || 0), 0);
      const onBets = Math.max(0, c.open.held - c.open.stakes);
      (out.pools.chains[chain] ||= []).push({ asset: p.asset, token: p.token, round: c.round, idle, defaultPool: (c.pools.find(x => x.round === 1) || {}).amount || 0, onBets, openBets: c.open.open, bets: c.open.bets });
      out.pools[p.asset] += idle + onBets;
    }
  }
  // Dollars to the dollar, ETH to 4 decimals, BTC to 6, OVER to the token.
  const r = { stable: v => Math.round(v), eth: v => +v.toFixed(4), btc: v => +v.toFixed(6), over: v => Math.round(v) };
  const tidy = o => { for (const k of Object.keys(r)) if (k in o) o[k] = r[k](o[k]); };
  for (const g of [out.wallets, out.admin, out.games]) { tidy(g); Object.values(g.chains).forEach(tidy); }
  tidy(out.pools);
  for (const list of Object.values(out.pools.chains)) for (const p of list) for (const k of ['idle', 'defaultPool', 'onBets']) p[k] = r[p.asset](p[k]);
  return out;
}

// What each of some wallets holds of the bankroll's coins on one chain, at that chain's pinned block.
async function walletsMoney(chain, addresses) {
  const calls = [], refs = [];
  addresses.forEach((address, i) => {
    calls.push({ to: MULTICALL3, data: ETH_BALANCE + addrWord(address) }); refs.push({ i, asset: 'eth', decimals: 18 });
    for (const asset of ASSETS) for (const [token, decimals] of Object.values(HOUSE.tokens[chain][asset] || {})) {
      calls.push({ to: token, data: SEL.balanceOf + addrWord(address) }); refs.push({ i, asset, decimals });
    }
  });
  const vals = await readMany(chain, calls);
  if (vals.some(v => v == null)) throw new Error(`a balance on ${CHAIN_NAMES[chain] || chain} didn’t load`);
  const out = addresses.map(() => ({ stable: 0, eth: 0, btc: 0 }));
  vals.forEach((v, k) => { out[refs[k].i][refs[k].asset] += Number(v / 10n ** BigInt(refs[k].decimals - 6)) / 1e6; });
  return out;
}

// When wallets join the bankroll list (BANK goes up), earlier readings are brought onto the
// new list: each wallet is read at each earlier row's own pinned block, after checking that
// block's hash, and added to that row's treasury figures. A row is changed only when every
// wallet it lacks was read; one that can't be read keeps its old list, and the comparison
// leaves it out (readingsFromHistory) until a later run fills it in. Today's own row is
// skipped: this run replaces it with a live reading. Must run while nothing else is reading,
// since it moves the pinned blocks. Returns what it added, for the fill log.
const FILL_BUDGET = 90_000;   // ms one run may spend here; rows it doesn't reach wait for the next run
async function fillBankroll(history, today) {
  const added = [], failed = [];
  const saved = ctx.blocks, started = Date.now();
  ctx.old = true;
  try {
    for (const row of history) {
      const from = row.bank || 1;
      if (!(row.def >= 4) || row.date === today || from >= BANK || !ok(row.walletStable) || !Array.isArray(row.eth) || !Array.isArray(row.btc)) continue;
      if (Date.now() - started > FILL_BUDGET) { failed.push(`${row.date} (left for the next run)`); continue; }
      const wallets = HOUSE.walletsLater.filter(w => w.bank > from && w.bank <= BANK);
      const onChains = [...new Set(wallets.map(w => w.chain))];
      const blocks = row.houseTransfers?.blocks;
      try {
        if (!onChains.every(chain => Number.isSafeInteger(blocks?.[chain]?.number) && blocks[chain].hash)) throw new Error('no pinned block');
        ctx.blocks = Object.fromEntries(onChains.map(chain => [chain, blocks[chain]]));
        // One chain's wallets in one read; the chains side by side, each from its own providers.
        const reads = await Promise.allSettled(onChains.map(async chain => {
          const block = blocks[chain], header = await readHeader(chain, blockTag(chain));
          if (header.number !== block.number || header.hash !== block.hash) throw new Error(`${chain} block ${block.number} doesn’t match its saved hash`);
          const mine = wallets.filter(w => w.chain === chain);
          const money = await walletsMoney(chain, mine.map(w => w.address));
          return mine.map((w, i) => ({ date: row.date, bank: w.bank, chain, address: w.address, block: block.number, stable: +money[i].stable.toFixed(2), eth: +money[i].eth.toFixed(6), btc: +money[i].btc.toFixed(8) }));
        }));
        const bad = reads.find(r => r.status === 'rejected');
        if (bad) throw bad.reason;
        const entries = reads.flatMap(r => r.value);
        const sum = k => entries.reduce((a, e) => a + e[k], 0);
        row.walletStable = Math.round(row.walletStable + sum('stable'));
        row.eth = [+(row.eth[0] + sum('eth')).toFixed(3), row.eth[1], row.eth[2]];
        row.btc = [+(row.btc[0] + sum('btc')).toFixed(4), row.btc[1], row.btc[2]];
        row.bank = BANK;
        added.push(...entries);
      } catch (e) { failed.push(`${row.date} (${e.message})`); }
    }
  } finally { ctx.blocks = saved; ctx.old = false; }
  return { added, failed };
}

// ETH and BTC in dollars, to put the house's coins on the same scale as its stablecoins.
async function majorPrices() {
  const j = await getJSON('https://coins.llama.fi/prices/current/coingecko:ethereum,coingecko:bitcoin');
  const p = id => Number(j && j.coins && j.coins[`coingecko:${id}`] && j.coins[`coingecko:${id}`].price);
  const eth = p('ethereum'), btc = p('bitcoin');
  if (!(eth > 100 && eth < 100_000) || !(btc > 1000 && btc < 10_000_000)) throw new Error('ETH or BTC price missing or out of range');
  return { eth, btc };
}

// OVER held by the OVER-collateral betting pools (the current round's pool contract on each chain).
async function overPoolSnapshot() {
  const out = { chains: {}, total: 0 };
  for (const [chain, pool] of Object.entries(OVER.overPools)) {
    const round = await ethCall(chain, pool, '0x146ca531');
    const roundPool = '0x' + (await ethCall(chain, pool, '0x4651f080' + round.toString(16).padStart(64, '0'))).toString(16).padStart(40, '0');
    if (/^0x0+$/.test(roundPool)) throw new Error(`${chain}: no OVER pool contract for round ${round}`);
    const over = await balanceOf(chain, OVER.tokens[chain], roundPool);
    out.chains[chain] = { round: Number(round), roundPool, over: Math.round(over) };
    out.total += over;
  }
  if (out.total < 0 || out.total > OVER.maxSupply) throw new Error(`OVER pool total ${tokens(out.total)} looks wrong`);
  out.total = Math.round(out.total);
  return out;
}

// Treasury wallets whose OVER balance moved by 10K or more since the previous good reading.
// Overtime's admin multisigs: whoever holds each chain's betting-pool upgrade key (read onchain as
// the owner of the pools' ProxyAdmin). Their OVER counts as the house's: Overtime controls it.
async function adminSnapshot(contractsList) {
  const byChain = {};
  for (const c of contractsList || []) if (c.adminOwner) (byChain[c.chain] ||= new Set()).add(c.adminOwner.toLowerCase());
  if (!Object.keys(byChain).length) throw new Error('no upgrade-key owners known');
  const treasury = new Set(treasuryFor().map(a => a.toLowerCase()));
  const out = { total: 0, chains: {} };
  for (const [chain, owners] of Object.entries(byChain)) {
    for (const a of owners) {
      if (treasury.has(a)) continue; // already counted as a treasury wallet
      const bal = await balanceOf(chain, OVER.tokens[chain], a);
      (out.chains[chain] ||= {})[a] = bal;
      out.total += bal;
    }
  }
  return out;
}

// ---------- Who controls an address ----------
// Used to tell a transfer to one of Overtime's own contracts from a transfer to anyone else. It
// labels receipts; it never changes a figure or the grade.
const GET_OWNERS = '0xa0e67e2b', GET_THRESHOLD = '0xe75235b8';   // Safe: getOwners(), getThreshold()

// Like readMany, but each call's full return data, or null when it failed or returned nothing.
async function readRaw(chain, calls) {
  if (!calls.length) return [];
  const raw = await rpcRaw(chain, 'eth_call', [{ to: MULTICALL3, data: encodeAggregate3(calls) }, blockTag(chain)]);
  const decoded = decodeAggregate3(raw);
  if (decoded.length !== calls.length) throw new Error(`batch reply had ${decoded.length} results for ${calls.length} calls`);
  return decoded.map(r => (r.success && r.data.length > 2 ? r.data : null));
}
const oneAddress = data => (data && /^0x0{24}[0-9a-f]{40}$/i.test(data) && !/^0x0{64}$/.test(data) ? '0x' + data.slice(-40).toLowerCase() : null);
function addressList(data) {   // an ABI-encoded address[]
  const h = (data || '').slice(2);
  if (h.length < 128 || BigInt('0x' + h.slice(0, 64)) !== 32n) return null;
  const n = Number(BigInt('0x' + h.slice(64, 128)));
  if (!(n > 0 && n <= 50) || h.length < 128 + n * 64) return null;
  const list = Array.from({ length: n }, (_, i) => oneAddress('0x' + h.slice(128 + i * 64, 192 + i * 64)));
  return list.every(Boolean) ? list : null;
}
// For each address: its owner(), and its signers and threshold when it is a Safe multisig.
async function ownership(chain, addresses) {
  const data = await readRaw(chain, addresses.flatMap(a => [SEL.owner, GET_OWNERS, GET_THRESHOLD].map(sel => ({ to: a, data: sel }))));
  return addresses.map((address, i) => {
    const signers = addressList(data[i * 3 + 1]), threshold = data[i * 3 + 2] ? Number(BigInt(data[i * 3 + 2].slice(0, 66))) : null;
    return { address, owner: oneAddress(data[i * 3]), signers: signers && threshold > 0 && threshold <= signers.length ? signers : null, threshold };
  });
}

// Overtime's own multisigs and the people who sign for them: the treasury Safes and the admin
// multisigs that hold the betting pools' upgrade key.
async function controlSnapshot(admin) {
  const safes = [], signers = new Set();
  for (const chain of chains) {
    const ours = [...new Set([...treasuryFor(), ...Object.keys(admin.chains[chain] || {})].map(a => a.toLowerCase()))];
    for (const o of await ownership(chain, ours)) {
      if (!o.signers) continue;
      safes.push({ chain, address: o.address, threshold: o.threshold, signers: o.signers.length });
      for (const a of o.signers) signers.add(a);
    }
  }
  if (!safes.length) throw new Error('none of Overtime’s multisigs answered');
  return { signers: [...signers].sort(), safes };
}

// Which of the addresses that received OVER from the house are Overtime's own: a contract whose
// owner, or whose upgrade key's owner, is the treasury or that chain's admin multisig; or a Safe
// that Overtime's signers can move on their own. Payouts from the THALES swap contracts go to
// their users, so those recipients aren't looked up.
async function recipientControl(events, admin, control) {
  const found = [];
  for (const chain of chains) {
    const swap = OVER.swapContracts[chain];
    const targets = [...new Set(events.filter(e => e.chain === chain && e.kind === 'external' && e.from !== swap).map(e => e.to))];
    if (!targets.length) continue;
    const ours = new Set([...treasuryFor(), ...Object.keys(admin.chains[chain] || {})].map(a => a.toLowerCase()));
    const who = by => (Object.keys(admin.chains[chain] || {}).includes(by) ? 'admin multisig' : 'treasury');
    const known = new Set(control ? control.signers : []);
    for (const o of await ownership(chain, targets)) {
      if (o.owner && ours.has(o.owner)) { found.push({ chain, address: o.address, how: 'owner', by: who(o.owner) }); continue; }
      if (o.signers) {
        if (o.signers.filter(a => known.has(a)).length >= o.threshold) found.push({ chain, address: o.address, how: 'signers', by: 'signers' });
        continue;
      }
      if (o.owner) continue;   // owned by someone else
      // A proxy with no owner() of its own: whoever holds its upgrade key.
      const key = toAddr(await storageAt(chain, o.address, ADMIN_SLOT));
      if (isZeroAddr(key)) continue;
      const holder = ours.has(key) ? key : (await ownership(chain, [key]))[0].owner;
      if (holder && ours.has(holder)) found.push({ chain, address: o.address, how: 'upgrade key', by: who(holder) });
    }
  }
  return found;
}

// Whose transfers are read: the treasury wallets counted under that definition, the admin
// multisigs, the buyback contracts and, from definition 5, the THALES swap contracts. Adding an
// owner starts a new comparison series.
function transferScope(admin, overCapital, def = Infinity) {
  const ownersByChain = {}, internalByChain = {};
  const addresses = values => [...new Set(values.filter(Boolean).map(a => a.toLowerCase()))].sort();
  for (const chain of chains) {
    ownersByChain[chain] = addresses([...treasuryFor(def), ...Object.keys(admin.chains[chain] || {}), OVER.buybackContracts[chain], def >= 5 ? OVER.swapContracts[chain] : null]);
    internalByChain[chain] = addresses([
      ...ownersByChain[chain], OVER.overPools[chain], ...Object.values(HOUSE.games[chain] || {}),
      ...(overCapital[chain]?.pools || []).map(p => p.address)
    ]);
  }
  return { ownersByChain, internalByChain };
}

// Replay only the inputs to the house check, using the same contracts, pool accounting and
// rounding as the daily job. Historical holder rankings are unnecessary for these four chains.
// Rows published before definition 5 left the THALES swap contracts out of the house, and rows
// before definition 6 the Arbitrum treasury Safe.
export async function historicalHouseReading({ blocks, env = process.env, fetchImpl, rpc, def = DEF }) {
  if (!chains.every(chain => Number.isSafeInteger(blocks?.[chain]?.number))) throw new Error('four block boundaries required');
  const withSwap = def >= 5;
  const saved = ctx;
  ctx = { ...ctx, blocks, env, rpc, fetch: fetchImpl || globalThis.fetch, errors: [] };
  try {
    const supply = await supplySnapshot({ discoverHolders: false, def });
    const { total: inventory, raw: inventoryRaw } = await buybackInventorySnapshot();
    const admin = await adminSnapshot(await contractWatch());
    const overCapital = {};
    let games = 0;
    for (const chain of chains) {
      if (OVER.overPools[chain]) overCapital[chain] = await bettingCapital(chain, OVER.overPools[chain], OVER.tokens[chain], OVER.decimals);
      const balances = await readMany(chain, Object.values(HOUSE.games[chain] || {}).map(address => ({
        to: OVER.tokens[chain], data: SEL.balanceOf + addrWord(address)
      })));
      if (balances.some(v => v == null)) throw new Error(`${chain}: missing historical game balance`);
      games += balances.reduce((total, v) => total + toTokens(v), 0);
    }
    const betting = summarizeCurrency(overCapital);
    if (!betting) throw new Error('historical OVER pools incomplete');
    const swap = withSwap ? (await swapSnapshot()).total : 0;
    const house = supply.treasury + admin.total + betting.total + Math.round(games) + swap;
    return {
      houseOver: Math.round(house), treasuryOver: Math.round(supply.treasury), adminOver: Math.round(admin.total),
      bettingOver: betting.total, gamesOver: Math.round(games), ...(withSwap ? { swapOver: Math.round(swap) } : {}),
      inventoryRaw, buybackInventory: Math.round(inventory),
      circulating: Math.round(supply.circulating), burned: Math.round(supply.burned),
      float: Math.round(supply.circulating - house - inventory), ...transferScope(admin, overCapital, def)
    };
  } finally { ctx = saved; }
}

export async function houseTransferCheckpoint({ blocks, previous, date, asOf, ownersByChain, internalByChain, inventoryRaw, rpc = rpcRaw }) {
  const result = { blocks, startDate: date, asOf, ownersByChain, internalByChain, inventoryRaw, boughtRaw: '0', burnedRaw: '0', events: [] };
  if (!previous) return result;
  const sameOwners = chains.every(chain => previous.ownersByChain[chain].join() === ownersByChain[chain].join());
  // A change of custody changes which balances belong to the house. Start a comparable series again.
  if (!sameOwners) return result;
  const { readHouseTransfers } = await import('../lib/house-transfers.js');
  const events = await Promise.all(chains.map(async chain => {
    const before = previous.blocks[chain], last = blocks[chain];
    const canonical = await readHeader(chain, '0x' + before.number.toString(16), rpc);
    if (canonical.hash !== before.hash || last.number < before.number) throw new Error(`${chain}: incompatible block boundaries`);
    if (last.number === before.number) return [];
    return readHouseTransfers({
      chain, fromBlock: before.number + 1, toBlock: last.number, rpc, token: OVER.tokens[chain],
      safeBox: OVER.buybackContracts[chain], owners: ownersByChain[chain],
      internalAddresses: [...new Set([...previous.internalByChain[chain], ...internalByChain[chain]])]
    });
  }));
  result.events = events.flat();
  for (const [chain, box] of Object.entries(OVER.buybackContracts)) {
    let expected = BigInt(previous.inventoryRaw[chain]);
    for (const e of result.events) if (e.chain === chain) {
      if (e.to === box) expected += BigInt(e.amount);
      if (e.from === box) expected -= BigInt(e.amount);
    }
    if (expected !== BigInt(inventoryRaw[chain])) throw new Error(`${chain}: SafeBox receipts do not reconcile with pinned inventory`);
  }
  result.startDate = previous.startDate;
  const total = (kind, initial) => result.events.reduce((sum, e) => e.kind === kind ? sum + BigInt(e.amount) : sum, BigInt(initial)).toString();
  result.boughtRaw = total('purchase', previous.boughtRaw);
  result.burnedRaw = total('burn', previous.burnedRaw);
  return result;
}

// Ordinary wallets (not contracts) on any chain's holder list, with their OVER on all four chains
// added up, Base included, read straight from each chain. The same address is the same owner on
// every chain for an ordinary wallet; for a contract it needn't be, so contracts aren't combined.
const isWallet = h => !h.contract || /7702|DeleGator/i.test(h.name || '');
async function walletTotals(chains, exclude) {
  const list = [...new Set(Object.values(chains).flatMap(c => (c.holders || []).filter(h => isWallet(h) && !exclude.has(h.address)).map(h => h.address)))];
  if (!list.length) return [];
  const out = list.map(address => ({ address, chains: {}, total: 0 }));
  for (const [chain, token] of Object.entries(OVER.tokens)) {
    const bals = await readMany(chain, list.map(a => ({ to: token, data: SEL.balanceOf + addrWord(a) })));
    if (bals.some(b => b == null)) throw new Error(`a wallet balance on ${chain} didn’t load`);
    bals.forEach((b, i) => { const v = toTokens(b); if (v >= 1) { out[i].chains[chain] = v; out[i].total += v; } }); // dust isn’t a holding
  }
  return out.sort((a, b) => b.total - a.total).slice(0, 20);
}

function walletMoves(prevSupply, supply, prevAdmin, admin) {
  if (!prevSupply || !supply) return [];
  const moves = [];
  for (const [chain, now] of Object.entries((admin && admin.chains) || {})) {
    const before = prevAdmin && prevAdmin.chains && prevAdmin.chains[chain];
    if (!before) continue;
    for (const [addr, bal] of Object.entries(now)) {
      if (!(addr in before)) continue;
      const d = bal - before[addr];
      if (Math.abs(d) >= 10_000) moves.push(`Admin multisig ${addr.slice(0, 6)}…${addr.slice(-4)} on ${CHAIN_NAMES[chain] || chain}: ${d > 0 ? '+' : '−'}${tokens(Math.abs(d))} OVER`);
    }
  }
  for (const [chain, c] of Object.entries(supply.chains || {})) {
    const before = prevSupply.chains && prevSupply.chains[chain] && prevSupply.chains[chain].treasuryBy;
    if (!before) continue;
    for (const [addr, bal] of Object.entries(c.treasuryBy || {})) {
      const d = bal - (before[addr] ?? 0);
      if (Math.abs(d) >= 10_000) moves.push(`${addr.slice(0, 6)}…${addr.slice(-4)} on ${CHAIN_NAMES[chain] || chain}: ${d > 0 ? '+' : '−'}${tokens(Math.abs(d))} OVER`);
    }
  }
  return moves;
}

// ---------- Market data ----------
async function liquiditySnapshot() {
  const addrs = Object.values(OVER.tokens);
  const isOver = a => addrs.includes(String(a || '').toLowerCase());
  let pairs = [];
  try {
    const j = await getJSON(`https://api.dexscreener.com/latest/dex/tokens/${addrs.join(',')}`, {}, 2);
    pairs = j.pairs || [];
  } catch { /* Fall through to the per-chain endpoint. */ }
  if (!pairs.length) {
    for (const [chain, token] of Object.entries(OVER.tokens)) {
      const list = await getJSON(`https://api.dexscreener.com/tokens/v1/${chain}/${token}`, {}, 2).catch(() => []);
      if (Array.isArray(list)) pairs.push(...list);
    }
  }
  if (!pairs.length) throw new Error('no DEX pairs returned');
  const seen = new Set();
  const pools = [];
  for (const p of pairs) {
    if (!isOver(p.baseToken && p.baseToken.address) && !isOver(p.quoteToken && p.quoteToken.address)) continue;
    const key = `${p.chainId}:${String(p.pairAddress).toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const overIsBase = isOver(p.baseToken.address);
    pools.push({
      chain: p.chainId,
      dex: p.dexId,
      version: (p.labels || []).join(' ') || null,
      pair: overIsBase ? `OVER/${p.quoteToken.symbol}` : `OVER/${p.baseToken.symbol}`,
      liquidityUsd: Math.round((p.liquidity && p.liquidity.usd) || 0),
      volume24h: Math.round((p.volume && p.volume.h24) || 0),
      url: p.url || null
    });
  }
  pools.sort((a, b) => b.liquidityUsd - a.liquidityUsd);
  if (!pools.length || !(pools[0].liquidityUsd > 0)) throw new Error('no OVER pools with liquidity');
  return {
    totalUsd: pools.reduce((s, p) => s + p.liquidityUsd, 0),
    volume24h: pools.reduce((s, p) => s + p.volume24h, 0),
    pools: pools.slice(0, 20)
  };
}

async function governanceSnapshot() {
  const query = `query { proposals(first: 10, skip: 0, where: { space_in: ["${OVER.snapshotSpace}"] }, orderBy: "created", orderDirection: desc) { id title created start end state choices scores scores_total votes symbol quorum link strategies { name } } }`;
  const j = await getJSON('https://hub.snapshot.org/graphql', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query })
  });
  if (j.errors) throw new Error(j.errors.map(e => e.message).join('; '));
  if (!(j.data && Array.isArray(j.data.proposals) && j.data.proposals.length)) throw new Error('no proposals returned');
  return {
    space: OVER.snapshotSpace,
    proposals: ((j.data && j.data.proposals) || []).map(p => ({
      id: p.id, title: p.title, state: p.state, created: p.created, start: p.start, end: p.end,
      link: p.link || `https://snapshot.box/#/s:${OVER.snapshotSpace}/proposal/${p.id}`,
      choices: p.choices, scores: p.scores, total: p.scores_total,
      votes: typeof p.votes === 'number' ? p.votes : null,
      symbol: p.symbol || null,
      quorum: typeof p.quorum === 'number' ? p.quorum : null,
      strategies: Array.isArray(p.strategies) ? p.strategies.map(x => x.name) : [],
      holderValue: HOLDER_VALUE.test(p.title || '')
    }))
  };
}

async function priceSnapshot() {
  const j = await getJSON('https://api.coingecko.com/api/v3/simple/price?ids=overtime&vs_currencies=usd&include_market_cap=true&include_24hr_change=true');
  const o = j && j.overtime;
  if (!o || !(o.usd > 0)) throw new Error('no CoinGecko price');
  return { usd: o.usd, mcap: o.usd_market_cap || null, change24h: typeof o.usd_24h_change === 'number' ? o.usd_24h_change / 100 : null };
}

// ---------- Alerts ----------
async function gh(p, method = 'GET', body) {
  const res = await ctx.fetch(`https://api.github.com/repos/${ctx.env.GITHUB_REPOSITORY}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${ctx.env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'content-type': 'application/json',
      'user-agent': UA
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!res.ok) throw new Error(`GitHub ${method} ${p}: HTTP ${res.status}`);
  return res.status === 204 ? null : res.json();
}

// A failed refresh can still produce a grade from carried-over figures. Only
// fresh grades advance the comparison, and only the rate needs a numeric value.
function alertBaselines(prev, checks = []) {
  const saved = { ...prev?.alertBaselines };
  // Snapshots before this map kept only house outflow across failed readings.
  if (!saved.houseOver && prev?.houseAlertBaseline) saved.houseOver = { state: prev.houseAlertBaseline };
  for (const c of [...(prev?.checks || []), ...checks]) {
    if (!c.stale && RANK[c.state] >= 0) {
      saved[c.id] = c.id === 'rate' ? { state: c.state, value: c.value } : { state: c.state };
    } else if (!saved[c.id]) {
      // First comparable Watch or Alert should still open an issue.
      saved[c.id] = { state: c.id === 'houseOver' || c.state === 'pending' ? 'pending' : 'unknown' };
    }
  }
  return saved;
}

async function sendAlerts(prev, next) {
  if (!ctx.env.GITHUB_TOKEN || !ctx.env.GITHUB_REPOSITORY || ctx.env.NO_ALERTS === '1' || !prev) return [];
  const sent = [];
  const openIssues = await gh('/issues?state=open&per_page=100');
  const marker = id => `<!-- overwatch:${id} -->`;

  const prior = alertBaselines(prev);
  for (const c of next.checks) {
    const before = prior[c.id];
    if (!before || c.stale) continue;
    if (RANK[c.state] < 0 || before.state === c.state) continue;
    const was = Math.max(0, RANK[before.state] ?? 0);
    if (RANK[c.state] > was) {
      // A legacy stale snapshot may have lost the grade of an existing issue.
      if (before.state === 'unknown' && openIssues.some(i => i.body?.includes(marker('check:' + c.id)))) continue;
      const title = `${c.title}: ${GRADE[before.state][1]} → ${GRADE[c.state][1]}`;
      const detail = next.alertDetail && next.alertDetail[c.id] ? `\n\n${next.alertDetail[c.id]}` : '';
      await gh('/issues', 'POST', { title: `[OVER watch] ${title}`, body: `${c.text}${detail}\n\n[Open OVER watch](${PAGE_URL})\n\n${marker('check:' + c.id)}` });
      sent.push(title);
    } else if (c.state === 'good') {
      for (const issue of openIssues.filter(i => (i.body || '').includes(marker('check:' + c.id)))) {
        await gh(`/issues/${issue.number}/comments`, 'POST', { body: [`Back to Healthy. ${c.text}`, next.alertDetail?.[c.id]].filter(Boolean).join('\n\n') });
        await gh(`/issues/${issue.number}`, 'PATCH', { state: 'closed', state_reason: 'completed' });
        sent.push(`closed #${issue.number}`);
      }
    }
  }

  // A buyback raise isn't a worse state, so it gets its own one-off alert.
  const rateNow = next.checks.find(c => c.id === 'rate');
  const rateBefore = prior.rate;
  const raised = THRESHOLDS.buybackRate.raised;
  if (rateNow && !rateNow.stale && ok(rateBefore?.value) && rateBefore.value < raised && rateNow.value >= raised) {
    await gh('/issues', 'POST', { title: '[OVER watch] Buyback rate up', body: `${rateNow.text}\n\n[Open OVER watch](${PAGE_URL})\n\n${marker('rate-up:' + new Date().toISOString().slice(0, 10))}` });
    sent.push('buyback rate up');
  }

  // A change to a betting pool's code, or to who can change it, against the last good reading (so a
  // change during an outage still shows), and only from a fresh read today. All of a day's changes
  // go in one issue, since an upgrade usually touches every pool at once.
  if (prev.contracts && next.contracts && next.sources.contracts && next.sources.contracts.ok) {
    const changes = [];
    for (const c of next.contracts) {
      const p = prev.contracts.find(x => x.chain === c.chain && x.proxy === c.proxy);
      if (!p) continue;
      const where = `${CHAIN_NAMES[c.chain] || c.chain} ${c.kind}`;
      const link = a => `${EXPLORER_ADDR[c.chain] || ''}${a}`;
      if (p.implementation && c.implementation && p.implementation !== c.implementation) {
        changes.push({ short: `code changed on the ${where}`, line: `- **${where}** (${link(c.proxy)}) runs new code. Before: ${link(p.implementation)}. Now: ${link(c.implementation)}.` });
      }
      if (p.adminOwner && c.adminOwner && p.adminOwner !== c.adminOwner) {
        changes.push({ short: `upgrade key moved on the ${where}`, line: `- **${where}** (${link(c.proxy)}): control of upgrades moved. Before: ${link(p.adminOwner)}. Now: ${link(c.adminOwner)}.` });
      }
    }
    if (changes.length) {
      const title = changes.length === 1 ? `Betting pool ${changes[0].short}` : `Betting pool contracts changed (${changes.length} changes)`;
      await gh('/issues', 'POST', { title: `[OVER watch] ${title}`, body: `${changes.map(c => c.line).join('\n')}\n\nWorth checking the governance forum for what changed.\n\n[Open OVER watch](${PAGE_URL})\n\n${marker('contracts:' + new Date(next.generatedAt * 1000).toISOString().slice(0, 10))}` });
      sent.push(title);
    }
  }

  // New votes: only proposals created after the last good governance read, so a gap or an odd
  // reply can never make old proposals look new.
  const since = prev.sources && prev.sources.governance && prev.sources.governance.asOf;
  if (prev.governance && next.governance && next.sources.governance.ok && since) {
    const known = new Set(prev.governance.proposals.map(p => p.id));
    const fresh = next.governance.proposals.filter(p => !known.has(p.id) && p.created > since - DAY);
    for (const p of fresh.reverse()) {
      const when = p.end ? ` Voting closes ${new Date(p.end * 1000).toUTCString().replace(/:\d\d GMT/, ' UTC')}.` : '';
      const who = ` Voters: ${voterGroup(p).label}.`;
      const tag = p.holderValue ? ' Touches buybacks, fees or the treasury.' : '';
      await gh('/issues', 'POST', { title: `[OVER watch] New vote: ${p.title}`, body: `${p.link}${when}${who}${tag}\n\n${marker('proposal:' + p.id)}` });
      sent.push(`vote: ${p.title}`);
    }
  }
  return sent;
}

// Which tokens DefiLlama files under the treasury's "own tokens" (OVER, or the old THALES).
function ownSymbols(treJ) {
  const own = treJ.chainTvls && treJ.chainTvls.OwnTokens;
  const rows = own && Array.isArray(own.tokensInUsd) ? own.tokensInUsd : [];
  const last = rows.length ? rows[rows.length - 1].tokens || {} : {};
  return Object.keys(last).filter(k => Number(last[k]) > 0);
}

// ---------- Main ----------
async function readJSON(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

async function main(now, OUT) {
  await mkdir(OUT, { recursive: true });
  const prev = await readJSON(path.join(OUT, 'latest.json'));
  const history = (await readJSON(path.join(OUT, 'history.json'))) || [];

  // Earlier bankroll readings first, while nothing else is reading. Normally there is nothing to do.
  const fill = await step('earlier bankroll readings', () => fillBankroll(history, new Date(now * 1000).toISOString().slice(0, 10)));
  if (fill?.failed.length) {
    ctx.errors.push(`earlier bankroll readings: ${fill.failed.length} not filled in yet, first ${fill.failed[0]}`);
    ctx.logError('[earlier bankroll readings]', fill.failed.join('; '));
  }

  ctx.blocks = await step('finalized block boundaries', () => finalizedBlocks(now));
  // Cross-chain totals require the full set of verified heights. Leave
  // unrelated feeds running, and let settle() mark cached balances stale.
  const chainStep = (name, fn) => ctx.blocks ? step(name, fn) : null;
  const series = (name, url, prevRows) => step(name, async () => {
    const points = dailySeries(await getJSON(url));
    const rows = checkSeries(name, points.map(p => [p.t, Math.round(p.v)]), prevRows, now);
    const yesterday = (Math.floor(now / DAY) - 1) * DAY;
    if (sumWindow(points, yesterday, 90) == null) throw new Error('incomplete or duplicate dates in the last 90 closed days');
    return rows;
  });
  const [revFresh, buyFresh, treJ, price, liquidity, governance, poolsFresh, inventoryFresh, swapFresh] = await Promise.all([
    series('house result', 'https://api.llama.fi/summary/fees/overtime?dataType=dailyRevenue&excludeTotalDataChartBreakdown=true', prev && prev.revenue),
    series('buybacks', 'https://api.llama.fi/summary/fees/overtime?dataType=dailyHoldersRevenue&excludeTotalDataChartBreakdown=true', prev && prev.buybacks),
    step('treasury', async () => {
      const j = await getJSON('https://api.llama.fi/treasury/overtime');
      checkSeries('treasury', treasuryToRows(parseTreasury(j)), prev && prev.treasury, now);
      return j;
    }),
    step('price', priceSnapshot),
    step('liquidity', liquiditySnapshot),
    step('governance', governanceSnapshot),
    chainStep('betting pools', poolSnapshot),
    chainStep('buyback inventory', buybackInventorySnapshot),
    chainStep('THALES swap contracts', swapSnapshot)
  ]);

  // Each source is either fresh today or carried over from the last good snapshot with its own
  // "as of" time, so the page can say how old it is and alerts can ignore it.
  const sources = {};
  const prevSrc = name => (prev && prev.sources && prev.sources[name]) || null;
  function settle(name, fresh, prevValue) {
    if (fresh != null) { sources[name] = { ok: true, asOf: now }; return fresh; }
    const p = prevSrc(name);
    sources[name] = { ok: false, asOf: p ? p.asOf : (prev && prevValue != null ? prev.generatedAt : null) };
    return prevValue != null ? prevValue : null;
  }

  const fresh = name => sources[name] && sources[name].ok;
  const inventory = settle('buybackInventory', inventoryFresh?.total, prev?.supply?.buybackInventory);
  const swap = settle('swap', swapFresh, prev?.swap);
  const revRows = settle('revenue', revFresh, prev && prev.revenue);
  const buyRows = settle('buybacks', buyFresh, prev && prev.buybacks);
  const treasury = treJ ? parseTreasury(treJ) : null;
  const treasuryRows = settle('treasury', treasury ? treasuryToRows(treasury) : null, prev && prev.treasury);
  // Pools from the old DefiLlama-based format included open bets; never carry those over.
  const pools = settle('pools', poolsFresh, prev && prev.pools && prev.pools.chains ? prev.pools : null);

  let priceData = price;
  if (priceData && !(priceData.mcap > 0) && treJ && Number(treJ.mcap) > 0) priceData.mcap = Number(treJ.mcap);
  priceData = settle('price', priceData, prev && prev.price);
  const supplyFresh = await chainStep('supply', supplySnapshot);
  const overPools = settle('overPools', await chainStep('OVER pools', overPoolSnapshot), prev && prev.overPools);
  const capital = await chainStep('betting money', capitalSnapshot);
  const bettingFresh = summarizeCapital(capital);
  if (capital && !bettingFresh) ctx.errors.push('betting money: not every pool was read in full');
  const betting = settle('betting', bettingFresh, prev && prev.betting);
  const contractsFresh = await chainStep('pool contracts', contractWatch);
  const contracts = settle('contracts', contractsFresh ? carryContracts(prev && prev.contracts, contractsFresh, now) : null, prev && prev.contracts);
  const admin = settle('admin', contracts ? await chainStep('admin multisigs', () => adminSnapshot(contracts)) : null, prev && prev.admin);
  const [houseFresh, majorsFresh] = await Promise.all([chainStep('house money', houseSnapshot), step('ETH and BTC prices', majorPrices)]);
  const house = settle('house', houseFresh, prev && prev.house);
  const majors = settle('majors', majorsFresh, prev && prev.majors);
  // The house's own OVER isn't free float: the treasury wallets, Overtime's admin multisigs, its
  // OVER in the betting pools (every round, plus its share of open OVER bets), the OVER in the
  // casino games' and Speed Markets' bankrolls, and the OVER waiting in the THALES swap contracts.
  if (supplyFresh && betting && admin) {
    const gamesOver = house ? house.games.over : 0;
    const swapOver = swap ? swap.total : 0;
    supplyFresh.adminOver = admin.total;
    supplyFresh.overPools = betting.over.total;
    supplyFresh.gamesOver = house ? gamesOver : null;
    supplyFresh.swapOver = swap ? swapOver : null;
    supplyFresh.house = supplyFresh.treasury + admin.total + betting.over.total + gamesOver + swapOver;
  }
  if (supplyFresh) {
    // Candidate discovery happens after supply accounting. One pinned
    // multicall verifies all Base balances without exposing any API key.
    const base = supplyFresh.chains.base;
    if (!base.holders?.length && ctx.blocks?.base) {
      try {
        const data = await getJSON(baseDiscoveryUrl, {}, 1, 6000);
        base.holders = await baseHolders(data, async addresses => {
          const values = await readMany('base', addresses.map(a => ({
            to: OVER.tokens.base, data: SEL.balanceOf + addrWord(a)
          })));
          return values.map(v => v == null ? null : toTokens(v));
        });
        base.holderSource = 'GoPlus';
      } catch {
        base.holders = null;
        base.holdersError = [base.holdersError, 'Base holder fallback unavailable'].filter(Boolean).join(', ');
      }
    }
    const lower = a => a.toLowerCase();
    const exclude = new Set([
      ...DEAD, ...treasuryFor(), ...Object.values(OVER.buybackContracts), ...Object.values(OVER.swapContracts), ...Object.values(OVER.locked).flat(), ...Object.values(OVER.overPools),
      ...Object.values(supplyFresh.chains).flatMap(c => (c.lockedBy || []).map(l => l.address)),
      ...Object.values((admin && admin.chains) || {}).flatMap(o => Object.keys(o)),
      ...Object.values(HOUSE.games).flatMap(g => Object.values(g)),
      ...[...Object.values((capital && capital.usdc) || {}), ...Object.values((capital && capital.over) || {})].flatMap(v => (v && v.pools ? v.pools.map(p => p.address) : []))
    ].map(lower));
    supplyFresh.wallets = await step('wallet totals', () => walletTotals(supplyFresh.chains, exclude));
  }
  const supply = settle('supply', supplyFresh, prev?.supply ? { ...prev.supply } : null);
  if (supply) {
    supply.buybackInventory = inventory;
    const complete = ['supply', 'contracts', 'admin', 'betting', 'house', 'swap', 'buybackInventory'].every(fresh);
    supply.float = complete ? supply.circulating - supply.house - inventory : null;
    supply.floatUsd = ok(supply.float) && fresh('price') ? supply.float * priceData.usd : null;
  }
  const liq = settle('liquidity', liquidity, prev && prev.liquidity);
  const gov = settle('governance', governance, prev && prev.governance);

  // Today's reading of the house's stablecoins goes into history first, so the checks and the
  // money reconciliation see it. History keeps only fresh readings.
  const date = new Date(now * 1000).toISOString().slice(0, 10);
  const treasuryNow = treasury && treasury.length ? treasury[treasury.length - 1] : null;
  const ownUsd = treasuryNow ? treasuryNow.own : (prev ? prev.treasuryOwnUsd : null);
  const row = {
    date,
    price: fresh('price') ? priceData.usd : null,
    mcap: fresh('price') ? priceData.mcap : null,
    treasuryStable: fresh('treasury') && treasuryNow ? Math.round(treasuryNow.stable) : null,
    // 2: betting money counts every pool and open bets; 3: house OVER counts the admin multisigs;
    // 4: the house's money and OVER count the casino, Speed Markets and its ETH and BTC, with the
    // treasury's stablecoins read onchain (Base included); 5: house OVER counts the THALES swap
    // contracts; 6: and the Arbitrum treasury Safe.
    def: DEF,
    bank: BANK,   // the bankroll's wallet list this row was read with; see BANK in lib/config.js
    poolUsdc: fresh('pools') ? pools.total : null,
    bettingUsdc: fresh('betting') ? betting.usdc.total : null,
    bettingOver: fresh('betting') ? betting.over.total : null,
    circulating: fresh('supply') ? Math.round(supply.circulating) : null,
    burned: fresh('supply') ? Math.round(supply.burned) : null,
    bridgeGap: fresh('supply') ? Math.round(supply.bridgeGap) : null,
    buybackInventory: fresh('buybackInventory') ? Math.round(inventory) : null,
    float: ok(supply?.float) ? Math.round(supply.float) : null,
    treasuryOver: fresh('supply') ? Math.round(supply.treasury) : null,
    poolOver: fresh('overPools') ? overPools.total : null,
    adminOver: fresh('admin') ? Math.round(admin.total) : null,
    houseOver: fresh('supply') && fresh('betting') && fresh('admin') && fresh('house') && fresh('swap') ? Math.round(supply.treasury + admin.total + betting.over.total + house.games.over + swap.total) : null,
    swapOver: fresh('swap') ? Math.round(swap.total) : null,
    moneyAsOf: ctx.blocks && fresh('house') && fresh('betting') ? now : null,
    walletStable: fresh('house') ? Math.round(house.wallets.stable + house.admin.stable) : null,   // treasury wallets and admin multisigs
    gamesUsdc: fresh('house') ? Math.round(house.games.stable) : null,
    gamesOver: fresh('house') ? Math.round(house.games.over) : null,
    eth: fresh('house') ? [house.wallets.eth + house.admin.eth, house.pools.eth, house.games.eth].map(v => +v.toFixed(3)) : null,  // coins: treasury wallets + admin multisigs, betting pools, casino + Speed Markets
    btc: fresh('house') ? [house.wallets.btc + house.admin.btc, house.pools.btc, house.games.btc].map(v => +v.toFixed(4)) : null,
    ethPrice: fresh('majors') ? Math.round(majors.eth * 100) / 100 : null,
    btcPrice: fresh('majors') ? Math.round(majors.btc) : null,
    liquidityUsd: fresh('liquidity') ? liq.totalUsd : null,
    volume24h: fresh('liquidity') ? liq.volume24h : null,
    checks: {}
  };
  // Always rebuild a day's interval from the last complete earlier date. Reruns replace the
  // same interval, and an outage leaves earlier cursors available for the next successful scan.
  const previous = history.filter(h => h.date < date && h.houseTransfers).at(-1)?.houseTransfers;
  const transferFresh = ctx.blocks && ['contracts', 'admin', 'betting', 'house', 'supply', 'swap', 'buybackInventory'].every(fresh)
    ? await step('house transfers', () => houseTransferCheckpoint({
        blocks: ctx.blocks, previous, date, asOf: now, inventoryRaw: inventoryFresh.raw, ...transferScope(admin, capital.over)
      })) : null;
  settle('houseTransfers', transferFresh, null);
  row.houseTransfers = transferFresh;
  // An OVER log outage need not erase the block evidence for USDC balances.
  // On a successful scan the same pins are already in the transfer checkpoint.
  if (!transferFresh && row.moneyAsOf != null) {
    row.moneyBlocks = Object.fromEntries(Object.keys(OVER.buybackContracts).map(chain => {
      const { number, hash } = ctx.blocks[chain];
      return [chain, { number, hash }];
    }));
  }
  // Who the house's OVER went to. Best effort: a failed lookup leaves the receipts unlabelled and
  // changes no figure.
  const control = (admin && fresh('admin') ? await step('Overtime signers', () => controlSnapshot(admin)) : null) || prev?.control || null;
  const owned = transferFresh && fresh('admin') ? await step('recipient owners', () => recipientControl(transferFresh.events, admin, control)) : null;
  if (owned && owned.length) row.houseOwned = owned;
  const i = history.findIndex(h => h.date === date);
  // Keep the entire earlier observation together on a failed intraday
  // refresh. Never attach an old transfer checkpoint to new balances.
  const keepPrior = !ctx.blocks && i >= 0 && (history[i].houseTransfers || history[i].moneyBlocks);
  if (i < 0) history.push(row);
  else if (!keepPrior) history[i] = row;
  history.sort((a, b) => a.date.localeCompare(b.date));

  // Checks run on exactly what gets published (fresh or carried over), on completed days only.
  const rev = snapshotDays(revRows, sources.revenue, now);
  const buy = snapshotDays(buyRows, sources.buybacks, now);
  const readings = readingsFromHistory(history);
  const stats = computeStats({ rev, buy, treasury: treasuryRows ? treasuryRows.map(([t, stable]) => ({ t, stable })) : null, readings,
    overReadings: keepPrior ? [] : overReadingsFromHistory(history) });
  const checks = computeChecks(stats).map(c => ({ ...c, stale: c.sources.some(n => !sources[n] || !sources[n].ok) }));
  row.checks = Object.fromEntries(checks.map(c => [c.id, c.stale ? `${c.state} (stale)` : c.state]));
  const flows = computeFlows(readings, rev, buy);
  const atDate = t => history.find(h => Date.parse(h.date) / 1000 === t);
  const flowReserves = flows.ready ? await step('buyback cash at bankroll endpoints', () =>
    collectFlowReserves(atDate(flows.from), atDate(flows.to), (chain, method, params) =>
      rpcRaw(chain, method, params, { archive: true, tries: 1, timeoutMs: 6500 }))) : null;
  const moves = fresh('supply') ? walletMoves(prev?.supply, supply, prev?.admin, fresh('admin') ? admin : null) : [];

  const baselines = alertBaselines(prev, checks);
  const next = {
    alertBaselines: baselines,
    houseAlertBaseline: baselines.houseOver.state,
    generatedAt: now,
    flowReserves,
    sources,
    price: priceData,
    revenue: revRows,
    buybacks: buyRows,
    treasury: treasuryRows,
    pools,
    overPools,
    treasuryOwnUsd: ownUsd,
    treasuryOwnSymbols: treJ ? ownSymbols(treJ) : (prev ? prev.treasuryOwnSymbols : null),
    supply,
    liquidity: liq,
    governance: gov,
    contracts,
    admin,
    betting,
    capital,
    house,
    swap,
    control,
    majors,
    checks,
    errors: ctx.errors,
    alertDetail: { houseOver: [houseEvidenceMarkdown(stats.overEvidence), moves.length ? `House wallets that moved since the last reading:\n- ${moves.join('\n- ')}` : null].filter(Boolean).join('\n\n') || null }
  };

  await writeFile(path.join(OUT, 'latest.json'), JSON.stringify(next));
  await writeFile(path.join(OUT, 'history.json'), JSON.stringify(history, null, 1));
  await writeFile(path.join(OUT, 'browser-history.json'), JSON.stringify(browserHistory(history)));
  if (fill?.added.length) {
    // What was added to earlier readings, and the block each figure was read at.
    const file = path.join(OUT, 'bankroll-fill.json');
    await writeFile(file, JSON.stringify([...((await readJSON(file)) || []), ...fill.added], null, 1));
  }
  if (treJ) {
    const last = Object.fromEntries(Object.entries(treJ.chainTvls || {}).map(([k, v]) => [k, {
      tvl: Array.isArray(v.tvl) && v.tvl.length ? v.tvl[v.tvl.length - 1] : null,
      tokens: Array.isArray(v.tokensInUsd) && v.tokensInUsd.length ? v.tokensInUsd[v.tokensInUsd.length - 1] : null,
      days: Array.isArray(v.tokensInUsd) ? v.tokensInUsd.length : 0
    }]));
    await writeFile(path.join(OUT, 'treasury-debug.json'), JSON.stringify({ current: treJ.currentChainTvls || null, last }, null, 1));
  }

  const sent = await step('alerts', () => sendAlerts(prev, next));
  ctx.log(`Snapshot ${date}: ${checks.map(c => `${c.id}=${c.state}${c.stale ? ' (stale)' : ''}`).join(', ')}`);
  if (stats.lastT) ctx.log(`Completed days through ${fmtDate(stats.lastT)}: 30d result ${money(stats.rev30)}, buybacks ${money(stats.buy30)}`);
  if (supply) ctx.log(`Supply${fresh('supply') ? '' : ' (carried over)'}: circulating ${Math.round(supply.circulating)}, treasury ${Math.round(supply.treasury)}`);
  if (swap) ctx.log(`THALES swap contracts${fresh('swap') ? '' : ' (carried over)'}: ${tokens(swap.total)} OVER (${Object.entries(swap.chains).map(([c, v]) => `${c} ${tokens(v)}`).join(', ')})`);
  if (overPools) ctx.log(`OVER pools${fresh('overPools') ? '' : ' (carried over)'}: ${tokens(overPools.total)} OVER (${Object.entries(overPools.chains).map(([c, v]) => `${c} ${tokens(v.over)} in round ${v.round}`).join(', ')})`);
  if (betting) ctx.log(`Betting money${fresh('betting') ? '' : ' (carried over)'}: ${money(betting.usdc.idle)} USDC in pools (${money(betting.usdc.defaultPools)} default) + ${money(betting.usdc.onBets)} house share of ${betting.usdc.openBets} open bets; ${tokens(betting.over.idle)} OVER in pools + ${tokens(betting.over.onBets)} on bets`);
  if (fill?.added.length) {
    const sum = k => fill.added.reduce((a, e) => a + e[k], 0), rows = new Set(fill.added.map(e => e.date)).size;
    ctx.log(`Earlier bankroll readings: ${rows} brought onto wallet list ${BANK} (${fill.added[0].date} to ${fill.added.at(-1).date}, ${new Set(fill.added.map(e => e.address)).size} wallets), adding on average ${money(sum('stable') / rows)} in stablecoins, ${(sum('eth') / rows).toFixed(3)} ETH and ${(sum('btc') / rows).toFixed(4)} BTC a reading`);
  }
  if (house) ctx.log(`House money${fresh('house') ? '' : ' (carried over)'}: treasury wallets ${money(house.wallets.stable)} stablecoins, ${house.wallets.eth.toFixed(2)} ETH, ${house.wallets.btc.toFixed(4)} BTC${house.admin ? `; admin multisigs ${money(house.admin.stable)} stablecoins, ${house.admin.eth.toFixed(2)} ETH` : ''}; ETH/BTC pools ${house.pools.eth.toFixed(2)} ETH, ${house.pools.btc.toFixed(4)} BTC (${Object.entries(house.pools.chains).map(([c, l]) => l.map(p => `${c} ${p.token} ${p.idle.toFixed(3)} in pools + ${p.onBets.toFixed(3)} on ${p.openBets}/${p.bets} bets`).join(', ')).join('; ')}); casino + Speed Markets ${money(house.games.stable)} stablecoins, ${house.games.eth.toFixed(2)} ETH, ${house.games.btc.toFixed(4)} BTC, ${tokens(house.games.over)} OVER${majors ? `; ETH ${money(majors.eth)}, BTC ${money(majors.btc)}` : ''}`);
  if (pools) ctx.log(`Betting pools${fresh('pools') ? '' : ' (carried over)'}: ${money(pools.total)} idle USDC (${Object.entries(pools.chains).map(([c, v]) => `${c} ${money(v.usdc)} in round ${v.round}`).join(', ')})`);
  if (flows.ready) ctx.log(`Money in/out over ${flows.days} days: result ${money(flows.result)}, buybacks ${money(flows.buys)}, house money ${money(flows.change)}, other ${money(flows.other)}`);
  if (liq) ctx.log(`Liquidity: ${money(liq.totalUsd)} in ${liq.pools.length} pools`);
  if (capital) for (const [kind, chains] of Object.entries(capital)) for (const [c, v] of Object.entries(chains)) {
    ctx.log(`Betting money (${kind}, ${c}): ${v.error ? 'failed: ' + v.error : `round ${v.round}; ${v.pools.map(p => `r${p.round}${p.round === 1 ? ' (default)' : ''} ${Math.round(p.amount)} [${p.bets} bets]`).join(', ')}; open bets ${v.open.skipped || `${v.open.open}/${v.open.bets} holding ${Math.round(v.open.held || 0)} (stakes ${v.open.stakes == null ? '?' : Math.round(v.open.stakes)})`}`}`);
  }
  if (sent && sent.length) ctx.log('Alerts:', sent.join(' | '));
  if (ctx.errors.length) ctx.log('Errors:', ctx.errors.join(' | '));
  return { next, history, sent: sent || [], stats, flows, ok: fresh('revenue') || fresh('treasury') };
}

// Run one snapshot. Everything has a default for the real job; tests override what they need.
export async function run({ now = Math.floor(Date.now() / 1000), fetchImpl, env = process.env, outDir, retryDelay = 1500, log = console.log, logError = console.error } = {}) {
  ctx = { fetch: fetchImpl || ((...a) => globalThis.fetch(...a)), env, errors: [], retryDelay, log, logError };
  const out = path.resolve(outDir || env.OUT_DIR || path.join(ROOT, 'data'));
  return main(now, out);
}

// Run when executed directly (node scripts/snapshot.mjs), not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await run();
  if (!result.ok) process.exitCode = 1; // nothing useful fetched
}
