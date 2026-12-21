import { collectRoundSpend, roundReceiptSpend } from './round-spend.js';

// Overtime's weekly chart shows 19 rounds, including the one still in progress.
// Dates are UTC. Check each label against the published Monday schedule before
// matching a result to money spent on either side of that Monday's cutoff.
export const ROUND_COUNT = 18;
const DAY = 86400, WEEK = 7 * DAY;
// getRoundStartTime(134) on the Optimism USDC pool. The dashboard hides seconds.
const START_134 = Date.UTC(2026, 11, 7, 15, 8, 31) / 1000;
const midnight = t => Math.floor(t / DAY) * DAY;

export function roundDates(week) {
  const start = START_134 + (week - 134) * WEEK;
  return { start, end: start + WEEK };
}

export const lastClosed = asOf => 133 + Math.floor((asOf - START_134) / WEEK);

// A saved set can trail the current round. Its observations must be consecutive,
// and every reported week must have been closed at the time of collection.
export function closedRounds(record, asOf) {
  const { observedAt, weeks } = record || {};
  if (!Number.isSafeInteger(asOf) || !Number.isSafeInteger(observedAt) || observedAt > asOf ||
      !Array.isArray(weeks) || weeks.length !== ROUND_COUNT) throw new Error('Invalid weekly dashboard reading');
  const latest = weeks.at(-1)?.[0];
  if (!Number.isSafeInteger(latest) || latest > lastClosed(observedAt)) throw new Error('Open dashboard round');
  return weeks.map((pair, i) => {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isSafeInteger)) throw new Error('Invalid round figures');
    const [week, revenue] = pair;
    if (week < 1 || week !== latest - ROUND_COUNT + 1 + i) throw new Error('Missing or open dashboard round');
    return { week, revenue, ...roundDates(week) };
  });
}

// Keep the window moving even when the official revenue reading is late.
// Missing Overtime revenue can never fall back to the Watch column.
export function roundWindow(record, now) {
  const reported = new Map(closedRounds(record, now).map(r => [r.week, r.revenue]));
  const last = lastClosed(now);
  return Array.from({ length: ROUND_COUNT }, (_, i) => {
    const week = last - ROUND_COUNT + 1 + i;
    return { week, ...roundDates(week), revenue: reported.get(week) ?? null };
  });
}

// Do not infer the result of a missing day. These are the seven whole UTC
// days starting on the same Monday, not interpolated LP-round earnings.
function utcWeek(values, start) {
  let total = 0;
  for (let t = midnight(start); t < midnight(start) + WEEK; t += DAY) {
    if (!Number.isFinite(values.get(t))) return null;
    total += values.get(t);
  }
  return total;
}

function daily(data, name) {
  const values = new Map();
  if (data?.sources?.[name]?.ok && data.sources[name].asOf === data.generatedAt) {
    for (const [day, value] of data[name] || []) {
      if (day < midnight(data.generatedAt)) values.set(day, values.has(day) ? null : value);
    }
  }
  return values;
}

export async function compareRounds(record, snapshot, now) {
  const rounds = roundWindow(record, now);
  const revenue = daily(snapshot, 'revenue'), buys = daily(snapshot, 'buybacks');
  const { spend, disagreements } = await collectRoundSpend({
    rounds, asOf: snapshot?.generatedAt, buybacks: [...buys], cache: record.cache
  });
  const receiptDifferences = new Map();
  const rows = rounds.map((r, i) => {
    const buybacks = spend[i].usd;
    const receipt = roundReceiptSpend(r, record.receipts, buys, snapshot?.generatedAt);
    for (const difference of receipt.differences) {
      if (!receiptDifferences.has(difference.day)) receiptDifferences.set(difference.day, { ...difference, weeks: [] });
      receiptDifferences.get(difference.day).weeks.push(r.week);
    }
    const feedCover = buybacks > 0 && r.revenue != null ? r.revenue / buybacks : null;
    return {
      ...r, buybacks, feedCover, cover: receipt.differences.length ? null : feedCover,
      receiptBuybacks: receipt.usd, receiptCover: receipt.usd > 0 && r.revenue != null ? r.revenue / receipt.usd : null,
      checkedDays: receipt.checkedDays, stateDays: receipt.stateDays, totalDays: receipt.totalDays,
      utcRevenue: utcWeek(revenue, r.start), utcBuybacks: utcWeek(buys, r.start)
    };
  }).reverse();
  const comparable = rows.filter(r => r.cover != null);
  const onchain = rows.filter(r => r.receiptCover != null);
  // Count missing spend in the same comparison as the headline. A stale
  // feed does not invalidate a round with complete contract readings.
  const contractsFirst = onchain.length > 0 || (!comparable.length && rows.some(r => r.checkedDays > 0));
  const pending = rows.filter(r => {
    if (r.revenue == null) return false;
    if (contractsFirst) return r.receiptCover == null;
    return r.cover == null && r.feedCover == null &&
      !disagreements.some(d => d.cutoff === r.start || d.cutoff === r.end) &&
      ![...receiptDifferences.values()].some(d => d.weeks.includes(r.week));
  }).length;
  return {
    contractsFirst, pending,
    rows, receiptDifferences: [...receiptDifferences.values()], disagreements: disagreements.map(d => ({
      ...d, weeks: rows.filter(r => r.start === d.cutoff || r.end === d.cutoff).map(r => r.week).reverse()
    })),
    observedAt: record.observedAt, missing: rows.filter(r => r.revenue == null).length,
    onchainCount: onchain.length, onchainShort: onchain.filter(r => r.revenue < r.receiptBuybacks).length,
    counted: comparable.length, short: comparable.filter(r => r.revenue < r.buybacks).length
  };
}
