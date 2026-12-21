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
  return splitExecutions(chain, logs, log => Number(BigInt(log.blockNumber)) < split);
}

export function splitExecutions(chain, logs, before) {
  const address = OVER.buybackContracts[chain];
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
    sums[before(log) ? 0 : 1] += spend;
  }
  const amounts = sums.map(Number);
  if (!amounts.every(integer)) throw new Error(`${chain}: USDC spend exceeds supported precision`);
  return amounts;
}

// The feed in the snapshot is rounded to whole dollars. Round the chain
// total in the same direction. Never round individual transactions or move
// the rounding difference to one side of the cutoff.
function matches(raw, reported) {
  return raw === reported || (reported % SCALE === 0 && Math.round(raw / SCALE) === reported / SCALE);
}

function validSplit(entry) {
  return entry?.version === 1 && chains.every(chain => {
    const pair = entry[chain];
    return Array.isArray(pair) && pair.length === 2 && pair.every(integer) && integer(pair[0] + pair[1]);
  });
}
const half = (entry, side) => chains.reduce((sum, chain) => sum + entry[chain][side], 0);
const amount = entry => half(entry, 0) + half(entry, 1);

function reconciled(entry, total, expected) {
  return matches(amount(entry), total) && (!expected || chains.every(chain =>
    matches(entry[chain][0] + entry[chain][1], expected[chain])));
}

async function readSplit(cutoff, total, expected, first, rpc, asOf) {
  const read = chain => chainSplit(chain, cutoff, first[chain], rpc);
  const skipped = chains.filter(chain => total > 0 && expected?.[chain] === 0);
  const pairs = await Promise.all(chains.map(async chain =>
    [chain, skipped.includes(chain) ? [0, 0] : await read(chain)]));
  const entry = { version: 1, ...Object.fromEntries(pairs) };
  // A conflict must describe actual observations on both chains. An inferred
  // zero is only useful as a shortcut when everything else agrees.
  if (!reconciled(entry, total, expected)) {
    for (const chain of skipped) entry[chain] = await read(chain);
    if (!reconciled(entry, total, expected)) entry.disagrees = { feedMicros: total, checkedAt: asOf };
  }
  return entry;
}

// Only the opening and closing days need chain reads. Keep their verified
// splits and unresolved comparisons separate from transient RPC failures.
// Cache-only callers (including the page) never initiate an onchain read.
export async function collectRoundSpend({
  rounds, buybacks, asOf, blocks, rpc, cache = {}, breakdown = [], onBoundary
}) {
  const daily = daysByTime(buybacks), reports = daysByTime(breakdown);
  const checked = {}, usable = new Map(), errors = new Set(), disagreements = [];
  const first = Object.fromEntries(chains.map(chain => [chain, blockFinder(chain, blocks?.[chain], rpc)]));
  function dayTotal(day) {
    if (!integer(asOf) || asOf < day + DAY) throw new Error(`Incomplete buyback day ${day}`);
    if (daily.get(day) == null) throw new Error(`Missing or duplicate buyback day ${day}`);
    return micros(daily.get(day));
  }

  // Retain prior observations even if this run is interrupted or a feed day
  // is missing. Only splits revalidated in this run enter the arithmetic.
  for (const [key, entry] of Object.entries(cache ?? {})) {
    if (integer(Number(key)) && validSplit(entry)) checked[key] = entry;
  }
  const cutoffs = new Set(rounds.flatMap(({ start, end }) => [start, end]));
  for (const t of [...cutoffs].filter(integer).sort((a, b) => b - a)) {
    const day = dayOf(t);
    if (day === t) continue;
    let total;
    try { total = dayTotal(day); }
    catch (e) { errors.add(e.message); continue; }
    const expected = reportedByChain(reports.get(day), total);
    let entry = checked[t];
    const conflict = entry?.disagrees;
    const waiting = conflict?.feedMicros === total && integer(conflict.checkedAt) &&
      conflict.checkedAt <= asOf && asOf - conflict.checkedAt < 7 * DAY;

    if (!waiting && (!entry || conflict || !reconciled(entry, total, expected))) {
      if (typeof rpc !== 'function') {
        errors.add(`No verified buyback split at ${t}`);
      } else if (conflict?.feedMicros === total && matches(amount(entry), total) && !expected) {
        // A matching aggregate alone cannot clear a known per-chain dispute.
        errors.add(`Missing chain breakdown for disputed buyback cutoff ${t}`);
      } else {
        try {
          entry = await readSplit(t, total, expected, first, rpc, asOf);
        } catch (e) {
          errors.add(`Buyback cutoff ${t}: ${e.message}`);
          // A temporary error cannot establish a new disagreement.
          if (!conflict) continue;
        }
        if (entry !== checked[t]) {
          checked[t] = entry;
          // Let a failed write stop the job. Do not mask it as a provider error.
          if (onBoundary) await onBoundary(checked);
        }
      }
    }
    if (!entry) continue;
    if (entry.disagrees || !reconciled(entry, total, expected)) {
      disagreements.push({ cutoff: t, feedUsd: total / SCALE, chainUsd: amount(entry) / SCALE });
    } else {
      usable.set(t, entry);
    }
  }

  const spend = [];
  for (const { start, end } of rounds) {
    let usd = null;
    try {
      if (!integer(start) || !integer(end) || end <= start) throw new Error('Invalid round dates');
      const opening = usable.get(start), closing = usable.get(end);
      if ((start === dayOf(start) || opening) && (end === dayOf(end) || closing)) {
        // Use the two actual halves. Subtracting a precise pre-cutoff amount
        // from the rounded UTC day would bias the following round.
        let raw = opening ? half(opening, 1) : 0;
        for (let day = dayOf(start) + (opening ? DAY : 0); day < dayOf(end); day += DAY) raw += dayTotal(day);
        if (closing) raw += half(closing, 0);
        if (dayOf(start) === dayOf(end) && opening) raw = half(closing, 0) - half(opening, 0);
        if (!integer(raw)) throw new Error('Invalid round spend');
        usd = raw / SCALE;
      }
    } catch (e) { errors.add(e.message); }
    spend.push({ start, end, usd });
  }
  return { spend, cache: checked, errors: [...errors], disagreements };
}

// Each weekly round touches eight UTC dates. A Monday has two sides of the
// pool cutoff; every other date has a single full day after midnight.
function receiptDates({ start, end }) {
  const dates = [];
  if (!integer(start) || !integer(end) || end - start !== 7 * DAY) return dates;
  for (let day = dayOf(start); day < end; day += DAY) {
    const cutoff = day === dayOf(start) ? start : day === dayOf(end) ? end : day;
    dates.push([day, cutoff]);
  }
  return dates;
}

function validReceipt(entry, day, cutoff) {
  if (!validSplit(entry)) return false;
  if (entry.baseSource != null && (entry.baseSource !== 'lastBuyback' ||
      day < Date.UTC(2026, 7, 10) / 1000 || day >= Date.UTC(2026, 11, 21) / 1000 ||
      entry.base[0] !== 0 || entry.base[1] !== 0)) return false;
  return entry.cutoff === cutoff && integer(entry.checkedAt) &&
    entry.checkedAt >= day + DAY && (cutoff !== day || half(entry, 0) === 0) && integer(amount(entry));
}

function feedMicros(daily, day) {
  if (!daily.has(day) || daily.get(day) == null) return null;
  try { return micros(daily.get(day)); } catch { return null; }
}

// Read actual executions from both chains, even when the feed reports zero.
// Keep completed historical observations when a later RPC attempt fails.
export async function collectReceiptDays({
  rounds, buybacks, asOf, blocks, rpc, receipts = {}, maxDays = 4, deadline = Infinity, onDay
}) {
  const dates = new Map(rounds.flatMap(receiptDates));
  const daily = daysByTime(buybacks), checked = {}, errors = [];
  const first = Object.fromEntries(chains.map(chain => [chain, blockFinder(chain, blocks?.[chain], rpc)]));
  for (const [day, cutoff] of dates) {
    if (validReceipt(receipts?.[day], day, cutoff)) checked[day] = receipts[day];
  }
  // Check new days before revisiting discrepancies. Use leftover capacity
  // to replace historical Base state checks with complete log scans.
  const due = [], disputed = [], archival = [];
  for (const [day, cutoff] of [...dates].sort(([a], [b]) => b - a)) {
    if (!integer(asOf) || day + DAY > asOf) continue;
    const old = checked[day], feed = feedMicros(daily, day);
    if (!old) due.push([day, cutoff, feed]);
    else if (feed !== null && !matches(amount(old), feed)) {
      if (old.feedMicros !== feed || asOf - old.checkedAt >= 7 * DAY) disputed.push([day, cutoff, feed]);
    }
    else if (old.baseSource && asOf > old.checkedAt) archival.push([day, cutoff, feed]);
  }
  for (const [day, cutoff, feed] of [...due, ...disputed, ...archival].slice(0, maxDays)) {
    if (typeof rpc !== 'function' || Date.now() >= deadline) break;
    try {
      const pairs = await Promise.all(chains.map(async chain =>
        [chain, await chainSplit(chain, cutoff, first[chain], rpc)]));
      const entry = { version: 1, cutoff, checkedAt: asOf, feedMicros: feed, ...Object.fromEntries(pairs) };
      if (!validReceipt(entry, day, cutoff)) throw new Error('Invalid combined spend');
      checked[day] = entry;
    } catch (e) {
      errors.push(`Buyback receipts for UTC day ${day}: ${e.message}`);
      continue;
    }
    if (onDay) await onDay({ ...checked });
  }
  return { receipts: checked, errors };
}

// Recompare archived receipts with today's feed so an upstream correction
// appears immediately. A round total requires both chains for every date.
export function roundReceiptSpend(round, receipts, buys, asOf) {
  const dates = receiptDates(round), differences = [];
  let raw = 0, checkedDays = 0, stateDays = 0;
  for (const [day, cutoff] of dates) {
    const entry = receipts?.[day];
    if (!integer(asOf) || day + DAY > asOf || !validReceipt(entry, day, cutoff)) continue;
    checkedDays++;
    if (entry.baseSource) stateDays++;
    const feed = feedMicros(buys, day);
    if (feed !== null && !matches(amount(entry), feed)) {
      differences.push({ day, feedUsd: feed / SCALE, chainUsd: amount(entry) / SCALE });
    }
    raw += cutoff === round.start ? half(entry, 1) : cutoff === round.end ? half(entry, 0) : amount(entry);
  }
  return { usd: dates.length && checkedDays === dates.length && integer(raw) ? raw / SCALE : null,
    checkedDays, stateDays, totalDays: dates.length, differences };
}
