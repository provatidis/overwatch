// Optional context only. A dashboard or provider outage must never block the
// daily snapshot, change thesis alerts or trigger repeated whole-site updates.
import { readFile, rename, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { rpcRaw } from './snapshot.mjs';
import { closedRounds, roundWindow, roundDates, lastClosed, ROUND_COUNT } from '../lib/rounds.js';
import { collectReceiptDays, collectRoundSpend } from '../lib/round-spend.js';

const label = t => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function readScreen(text, week) {
  const { start, end } = roundDates(week);
  const title = `Week ${week} · ${label(start)} – ${label(end)}`;
  const page = text.replace(/\s+/g, ' ');
  if (!/Monday 15:08 UTC to the next Monday/i.test(page)) throw new Error('Dashboard cutoff changed');
  const section = page.split(title)[1]?.split(/All products|Week [0-9]+ ·/i)[0];
  const value = section?.match(/Week volume.*?Active users.*?New users.*?Revenue\s*(?:ě\s*)?([−-]?)\$([0-9]{1,3}(?:,[0-9]{3})*)(?= |$)/i);
  if (!value || /in progress/i.test(section)) throw new Error(`Missing or open round ${week}`);
  return [week, (value[1] ? -1 : 1) * Number(value[2].replaceAll(',', ''))];
}

// A reviewer can save one or more complete weekly screens as plain text.
// No direct API key, account details, live figures or HTML enter the repository.
export function importScreens(saved, screens, now) {
  const weeks = closedRounds(saved, now).map(r => [r.week, r.revenue]);
  for (const screen of screens) {
    const week = weeks.at(-1)[0] + 1;
    if (week > lastClosed(now)) throw new Error(`Round ${week} is still open`);
    weeks.push(readScreen(screen, week));
  }
  const reading = { observedAt: now, weeks: weeks.slice(-ROUND_COUNT) };
  closedRounds(reading, now);
  return reading;
}

export function serialize({ observedAt, weeks, cache, receipts }) {
  // One line per reading keeps the weekly data diff reviewable.
  const rows = weeks.map(([n, v]) => `    [${n}, ${v}]`);
  const map = value => '{\n' + Object.entries(value).map(([time, split]) =>
    `    "${time}": ${JSON.stringify(split)}`).join(',\n') + '\n  }';
  return `{\n  "observedAt": ${observedAt},\n  "weeks": [\n${rows.join(',\n')}\n  ],\n  "cache": ${map(cache)}` +
    (receipts ? `,\n  "receipts": ${map(receipts)}` : '') + '\n}\n';
}

// Stage outside data/ so a hard stop can never publish a partial JSON file
// via the workflow's git add data. Rename is atomic within this checkout.
export async function saveRounds(file, record) {
  const temp = new URL('../.rounds-' + process.pid + '.tmp', file);
  await writeFile(temp, serialize(record));
  await rename(temp, file);
}

// Leave time for a fallback inside the weekly step's 100-second limit.
// A stalled provider gets another chance on the next run.
export function roundRpc() {
  const policy = { tries: 1, timeoutMs: 8_000, timedOut: new Set() };
  return (chain, method, params) => rpcRaw(chain, method, params, policy);
}

export async function updateRounds({ saved, reading, snapshot, blocks, rpc, breakdown, now, checkpoint,
  maxReceiptDays = 0, receiptDeadline = Infinity }) {
  const record = reading ?? saved;
  const rounds = roundWindow(record, now);
  if (reading && reading.observedAt < saved.observedAt) throw new Error('Older dashboard reading');
  if (snapshot?.sources?.buybacks?.ok !== true || snapshot.sources.buybacks.asOf !== snapshot.generatedAt) {
    throw new Error('Buybacks did not refresh');
  }
  // An ending Monday must be complete before its two halves can be verified.
  const complete = rounds.filter(r => r.end < Math.floor(snapshot.generatedAt / 86400) * 86400);
  const bounds = new Set(rounds.flatMap(r => [String(r.start), String(r.end)]));
  const cache = Object.fromEntries(Object.entries(saved.cache || {}).filter(([t]) => bounds.has(t)));
  const input = { rounds: complete, asOf: snapshot.generatedAt, buybacks: snapshot.buybacks, blocks, cache };
  let receipts = saved.receipts;
  const withCache = cache => ({ observedAt: record.observedAt, weeks: record.weeks, cache, ...(receipts && { receipts }) });
  let result = await collectRoundSpend(input);
  if (result.errors.length) {
    let reports = [], breakdownError;
    try { reports = await breakdown?.(); }
    catch (e) { breakdownError = `Buyback chain breakdown: ${e.message}`; }
    result = await collectRoundSpend({
      ...input, rpc, breakdown: reports,
      onBoundary: checkpoint && (splits => checkpoint(withCache({ ...splits })))
    });
    if (breakdownError) result.errors.push(breakdownError);
  }
  if (maxReceiptDays > 0) {
    const ongoing = roundDates(lastClosed(now) + 1);
    const audit = await collectReceiptDays({
      ...input, rounds: [...rounds, ongoing], rpc, receipts, maxDays: maxReceiptDays, deadline: receiptDeadline,
      onDay: async days => {
        receipts = days;
        if (checkpoint) await checkpoint(withCache(result.cache));
      }
    });
    receipts = audit.receipts;
    result.errors.push(...audit.errors);
  }
  return { record: withCache(result.cache), errors: result.errors, disagreements: result.disagreements };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = name => new URL(`../data/${name}.json`, import.meta.url);
  const load = name => readFile(file(name), 'utf8').then(JSON.parse);
  const [saved, snapshot, history] = await Promise.all(['rounds', 'latest', 'history'].map(load));
  const now = Math.floor(Date.now() / 1000);
  const screens = await Promise.all(process.argv.slice(2).map(filename => readFile(filename, 'utf8')));
  const reading = screens.length ? importScreens(saved, screens, now) : null;
  if (lastClosed(now) > (reading ?? saved).weeks.at(-1)[0]) {
    console.warn('::warning::New closed rounds are awaiting published revenue. See the weekly comparison in README.md.');
  }
  const checkpoint = history.at(-1)?.houseTransfers;
  const blocks = checkpoint?.asOf === snapshot.generatedAt ? checkpoint.blocks : null;
  const breakdown = async () => {
    const res = await fetch('https://api.llama.fi/summary/fees/overtime?dataType=dailyHoldersRevenue', { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Buyback breakdown HTTP ${res.status}`);
    return (await res.json()).totalDataChartBreakdown;
  };
  const save = record => saveRounds(file('rounds'), record);
  const { record, errors, disagreements } = await updateRounds({
    saved, reading, snapshot, blocks, rpc: roundRpc(), breakdown, now, checkpoint: save,
    maxReceiptDays: 4, receiptDeadline: (now + 75) * 1000
  });
  await save(record);
  console.log(`Dashboard through round ${record.weeks.at(-1)[0]}, read ${new Date(record.observedAt * 1000).toISOString()}`);
  for (const { cutoff, feedUsd, chainUsd } of disagreements) {
    const date = new Date(cutoff * 1000).toISOString().slice(0, 10);
    const reason = Math.round(chainUsd) === feedUsd
      ? 'The chain breakdown needs a recheck.'
      : `SafeBoxes ${chainUsd} USDC, DefiLlama $${feedUsd}.`;
    console.warn(`::warning::${date} buybacks disagree. ${reason} Affected rounds excluded pending recheck.`);
  }
  if (errors.length) console.warn('::warning::Incomplete round spend. Will retry at the next daily reading.', errors);
}
