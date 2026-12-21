import { OVER } from './config.js';
import { BUYBACK_TOPIC, readLogs } from './house-transfers.js';

const DAY = 86_400;
const SCALE = 1_000_000; // USDC has six decimals on both SafeBoxes.
const chains = Object.keys(OVER.buybackContracts);
const dayOf = time => Math.floor(time / DAY) * DAY;
const integer = n => Number.isSafeInteger(n) && n >= 0;
const hex = n => '0x' + n.toString(16);

function micros(usd) {
  const raw = Math.round(usd * SCALE);
  if (!Number.isFinite(usd) || !integer(raw) || usd !== raw / SCALE) throw new Error('Invalid daily USDC amount');
  return raw;
}

function daysByTime(rows) {
  const days = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(row) || !integer(row[0]) || dayOf(row[0]) !== row[0]) continue;
    days.set(row[0], days.has(row[0]) ? null : row[1]);
  }
  return days;
}

// Find the first finalized block at or after a Unix second. Two actual header
// timestamps give the initial guess. Bracketing and binary search decide the
// result, even if the historical cadence changes or many blocks share a second.
function blockFinder(chain, head, rpc) {
  const heights = new Map(), times = new Map();
  async function header(number) {
    if (number === head.number) return head;
    if (!heights.has(number)) heights.set(number, (async () => {
      const b = await rpc(chain, 'eth_getBlockByNumber', [hex(number), false]);
      if (!/^0x[\da-f]+$/i.test(b?.number) || Number(BigInt(b.number)) !== number ||
          !/^0x[\da-f]+$/i.test(b.timestamp) || !integer(Number(BigInt(b.timestamp)))) {
        throw new Error(`${chain}: invalid header at block ${number}`);
      }
      return { number, timestamp: Number(BigInt(b.timestamp)) };
    })());
    return heights.get(number);
  }
  async function find(time) {
    if (!integer(head?.number) || !integer(head.timestamp) || head.timestamp < time) {
      throw new Error(`${chain}: cutoff lacks a finalized block`);
    }
    const sample = await header(Math.max(0, head.number - 10_000));
    const dt = head.timestamp - sample.timestamp;
    const rate = dt > 0 ? (head.number - sample.number) / dt : 0;
    const bounded = n => Math.max(0, Math.min(n, head.number));
    const guess = await header(bounded(Math.round(head.number - (head.timestamp - time) * rate)));
    let lo = guess, hi = guess, step = 1;
    if (guess.timestamp >= time) {
      while (lo.timestamp >= time) {
        if (lo.number === 0) return 0;
        hi = lo;
        lo = await header(bounded(guess.number - step));
        step *= 2;
      }
    } else {
      while (hi.timestamp < time) {
        lo = hi;
        hi = await header(bounded(guess.number + step));
        step *= 2;
      }
    }
    while (hi.number - lo.number > 1) {
      const mid = await header(Math.floor((lo.number + hi.number) / 2));
      if (mid.timestamp < time) lo = mid;
      else hi = mid;
    }
    return hi.number;
  }
  return time => {
    if (!times.has(time)) times.set(time, find(time));
    return times.get(time);
  };
}

// Only an explicit zero for a chain can avoid its log scan. Both SafeBoxes
// must be named, all other chains must report zero and the total must agree.
function reportedByChain(row, total) {
  if (!row || typeof row !== 'object') return null;
  const names = { 'OP Mainnet': 'optimism', Base: 'base' };
  const amounts = {};
  for (const [name, protocols] of Object.entries(row)) {
    if (!protocols || Object.keys(protocols).length !== 1 || !Number.isFinite(protocols.Overtime)) return null;
    let raw;
    try { raw = micros(protocols.Overtime); } catch { return null; }
    if (names[name]) amounts[names[name]] = raw;
    else if (raw !== 0) return null;
  }
  return amounts.optimism + amounts.base === total ? amounts : null;
}

async function chainSplit(chain, cutoff, firstBlock, rpc) {
  const day = dayOf(cutoff), address = OVER.buybackContracts[chain];
  const [start, split, end] = await Promise.all([day, cutoff, day + DAY].map(firstBlock));
  const logs = await readLogs(chain, rpc, { address, topics: [BUYBACK_TOPIC] }, start, end - 1);
  const sums = [0n, 0n], seen = new Set();
  for (const log of logs) {
    if (log.address?.toLowerCase() !== address || log.topics?.length !== 1 ||
        log.topics[0]?.toLowerCase() !== BUYBACK_TOPIC || !/^0x[\da-f]{128}$/i.test(log.data) ||
        !/^0x[\da-f]+$/i.test(log.logIndex)) throw new Error(`${chain}: invalid SafeBox execution log`);
    const id = log.transactionHash.toLowerCase() + ':' + BigInt(log.logIndex);
    if (seen.has(id)) throw new Error(`${chain}: duplicate SafeBox execution log`);
    seen.add(id);
    const spend = BigInt(log.data.slice(0, 66)), received = BigInt('0x' + log.data.slice(66));
    if (!spend || !received) throw new Error(`${chain}: empty SafeBox execution`);
    sums[Number(BigInt(log.blockNumber)) < split ? 0 : 1] += spend;
  }
  const amounts = sums.map(Number);
  if (!amounts.every(integer)) throw new Error(`${chain}: USDC spend exceeds supported precision`);
  return amounts;
}

function reconciled(entry, total, expected) {
  if (entry?.version !== 1) return false;
  let sum = 0;
  for (const chain of chains) {
    const pair = entry[chain];
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(integer)) return false;
    const amount = pair[0] + pair[1];
    if (expected && amount !== expected[chain]) return false;
    sum += amount;
  }
  return sum === total;
}

// Only boundary days need chain reads. Adjacent rounds share a verified split
// and subsequent runs can reuse it while the daily totals continue to agree.
// The round includes its start and excludes its end. Never publish a partial sum.
// Without rpc, use only cached verified splits; a missing split leaves the round pending.
export async function collectRoundSpend({ rounds, buybacks, asOf, blocks, rpc, cache = {}, breakdown = [] }) {
  const daily = daysByTime(buybacks), reports = daysByTime(breakdown);
  const checked = {}, boundaries = new Map(), errors = new Set();
  const first = Object.fromEntries(chains.map(chain => [chain, blockFinder(chain, blocks?.[chain], rpc)]));
  function dayTotal(day) {
    if (!integer(asOf) || asOf < day + DAY) throw new Error(`Incomplete buyback day ${day}`);
    if (daily.get(day) == null) throw new Error(`Missing or duplicate buyback day ${day}`);
    return micros(daily.get(day));
  }
  for (const [key, entry] of Object.entries(cache ?? {})) {
    const time = Number(key), day = dayOf(time);
    if (!integer(time) || time === day || day + DAY > asOf || daily.get(day) == null) continue;
    try {
      const total = dayTotal(day);
      if (reconciled(entry, total, reportedByChain(reports.get(day), total))) checked[key] = entry;
    } catch { /* A revised or incomplete feed cannot validate this cached day. */ }
  }
  async function before(cutoff) {
    const day = dayOf(cutoff);
    if (cutoff === day) return 0;
    const total = dayTotal(day), expected = reportedByChain(reports.get(day), total);
    let entry = checked[cutoff];
    if (!entry) {
      if (typeof rpc !== 'function') throw new Error(`No verified buyback split at ${cutoff}`);
      const pairs = await Promise.all(chains.map(async chain => {
        const skip = total > 0 && expected?.[chain] === 0;
        return [chain, skip ? [0, 0] : await chainSplit(chain, cutoff, first[chain], rpc)];
      }));
      entry = { version: 1, ...Object.fromEntries(pairs) };
      if (!reconciled(entry, total, expected)) throw new Error(`SafeBox spend disagrees with UTC buybacks for day ${day}`);
    }
    checked[cutoff] = entry;
    return chains.reduce((sum, chain) => sum + entry[chain][0], 0);
  }
  function boundary(t) {
    if (!boundaries.has(t)) boundaries.set(t, before(t));
    return boundaries.get(t);
  }
  const spend = [];
  for (const { start, end } of rounds) {
    let usd = null;
    try {
      if (!integer(start) || !integer(end) || end <= start) throw new Error('Invalid round dates');
      let raw = 0;
      for (let day = dayOf(start); day < dayOf(end); day += DAY) raw += dayTotal(day);
      raw -= await boundary(start);
      raw += await boundary(end);
      if (!integer(raw)) throw new Error('Invalid round spend');
      usd = raw / SCALE;
    } catch (e) { errors.add(e.message); }
    spend.push({ start, end, usd });
  }
  return { spend, cache: checked, errors: [...errors] };
}
