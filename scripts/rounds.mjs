// Optional context only. A dashboard or provider outage must never block the
// daily snapshot, change thesis alerts or trigger repeated whole-site updates.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { rpcRaw } from './snapshot.mjs';
import { closedRounds } from '../lib/rounds.js';
import { collectRoundSpend } from '../lib/round-spend.js';

export function serialize({ observedAt, weeks, cache }) {
  // One line per reading keeps the weekly data diff reviewable.
  const rows = weeks.map(([n, v]) => `    [${n}, ${v}]`);
  const days = Object.entries(cache).map(([time, split]) => `    "${time}": ${JSON.stringify(split)}`);
  return `{\n  "observedAt": ${observedAt},\n  "weeks": [\n${rows.join(',\n')}\n  ],\n  "cache": {\n${days.join(',\n')}\n  }\n}\n`;
}

export async function updateRounds({ saved, reading, snapshot, blocks, rpc, breakdown, now }) {
  const record = reading ?? saved;
  const rounds = closedRounds(record, now);
  if (reading && reading.observedAt < saved.observedAt) throw new Error('Older dashboard reading');
  if (snapshot?.sources?.buybacks?.ok !== true || snapshot.sources.buybacks.asOf !== snapshot.generatedAt) {
    throw new Error('Buybacks did not refresh');
  }
  // An ending Monday must be complete before its two halves can be verified.
  const complete = rounds.filter(r => r.end < Math.floor(snapshot.generatedAt / 86400) * 86400);
  const bounds = new Set(rounds.flatMap(r => [String(r.start), String(r.end)]));
  const cache = Object.fromEntries(Object.entries(saved.cache || {}).filter(([t]) => bounds.has(t)));
  const input = { rounds: complete, asOf: snapshot.generatedAt, buybacks: snapshot.buybacks, blocks, cache };
  let result = await collectRoundSpend(input);
  if (result.errors.length) {
    result = await collectRoundSpend({ ...input, rpc, breakdown: await breakdown() });
  }
  return { record: { observedAt: record.observedAt, weeks: record.weeks, cache: result.cache }, errors: result.errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = name => new URL(`../data/${name}.json`, import.meta.url);
  const load = name => readFile(file(name), 'utf8').then(JSON.parse);
  const [saved, snapshot, history] = await Promise.all(['rounds', 'latest', 'history'].map(load));
  const reading = process.env.OVERTIME_ROUNDS ? JSON.parse(process.env.OVERTIME_ROUNDS) : null;
  const checkpoint = history.at(-1)?.houseTransfers;
  const blocks = checkpoint?.asOf === snapshot.generatedAt ? checkpoint.blocks : null;
  const breakdown = async () => {
    const res = await fetch('https://api.llama.fi/summary/fees/overtime?dataType=dailyHoldersRevenue', { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Buyback breakdown HTTP ${res.status}`);
    return (await res.json()).totalDataChartBreakdown;
  };
  const { record, errors } = await updateRounds({
    saved, reading, snapshot, blocks, rpc: rpcRaw, breakdown, now: Math.floor(Date.now() / 1000)
  });
  await writeFile(file('rounds'), serialize(record));
  console.log(`Dashboard through round ${record.weeks.at(-1)[0]}, read ${new Date(record.observedAt * 1000).toISOString()}`);
  if (errors.length) console.warn('::warning::Incomplete round spend. Will retry at the next daily reading.', errors);
}
