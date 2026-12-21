import { collectRoundSpend } from './round-spend.js';

// Overtime's weekly chart shows 19 rounds, including the one still in progress.
// Dates are UTC. Check each label against the published Monday schedule before
// matching a result to money spent on either side of that Monday's cutoff.
export const DASHBOARD = 'https://www.overtimemarkets.xyz/dashboard?tab=weekly';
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

// Validate both the reader's output and the saved record. A cached set can be
// older than today's snapshot, but must be complete for the time it was read.
export function closedRounds(record, asOf) {
  const { observedAt, weeks } = record || {};
  if (!Number.isSafeInteger(asOf) || !Number.isSafeInteger(observedAt) || observedAt > asOf ||
      !Array.isArray(weeks) || weeks.length !== ROUND_COUNT) throw new Error('Invalid weekly dashboard reading');
  return weeks.map((pair, i) => {
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isSafeInteger)) throw new Error('Invalid round figures');
    const [week, revenue] = pair;
    if (week < 1 || week !== lastClosed(observedAt) - ROUND_COUNT + 1 + i) throw new Error('Missing or open dashboard round');
    return { week, revenue, ...roundDates(week) };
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
  const rounds = closedRounds(record, now);
  const revenue = daily(snapshot, 'revenue'), buys = daily(snapshot, 'buybacks');
  const { spend } = await collectRoundSpend({
    rounds, asOf: snapshot?.generatedAt, buybacks: [...buys], cache: record.cache
  });
  const rows = rounds.map((r, i) => {
    const buybacks = spend[i].usd;
    return {
      ...r, buybacks, cover: buybacks > 0 ? r.revenue / buybacks : null,
      utcRevenue: utcWeek(revenue, r.start), utcBuybacks: utcWeek(buys, r.start)
    };
  }).reverse();
  const comparable = rows.filter(r => r.buybacks > 0);
  return {
    rows, observedAt: record.observedAt, missing: lastClosed(now) - rows[0].week,
    counted: comparable.length, short: comparable.filter(r => r.revenue < r.buybacks).length
  };
}
