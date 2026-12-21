// Read only the public weekly screen. No wallet, personal profile, API key or sign-in.
// This runs in the read-only job. Only validated week numbers and dollar totals leave it.
import { appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { DASHBOARD, ROUND_COUNT, closedRounds, lastClosed, roundDates } from '../../lib/rounds.js';

const label = t => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

export function readScreen(text, week) {
  const { start, end } = roundDates(week);
  const title = `Week ${week} · ${label(start)} – ${label(end)}`;
  const page = text.replace(/\s+/g, ' ');
  if (!/Monday 15:08 UTC to the next Monday/i.test(page)) throw new Error('Dashboard cutoff changed');
  const section = page.split(title)[1]?.split(/All products/i)[0];
  const value = section?.match(/Week volume.*?Active users.*?New users.*?Revenue\s*([−-]?)\$([0-9]{1,3}(?:,[0-9]{3})*)(?= |$)/i);
  if (!value || /in progress/i.test(section)) throw new Error(`Missing or open round ${week}`);
  return [week, (value[1] ? -1 : 1) * Number(value[2].replaceAll(',', ''))];
}

export async function readDashboard(page, observedAt) {
  const response = await page.goto(DASHBOARD, { waitUntil: 'domcontentloaded', timeout: 30000 });
  if (!response?.ok()) throw new Error(`Dashboard returned HTTP ${response?.status()}`);
  const weeks = [];
  for (let week = lastClosed(observedAt); weeks.length < ROUND_COUNT; week--) {
    await page.getByRole('heading', { level: 2, name: new RegExp('^Week ' + week + ' ·', 'i') }).waitFor({ timeout: 20000 });
    weeks.unshift(readScreen(await page.locator('body').innerText(), week));
    if (weeks.length < ROUND_COUNT) await page.getByRole('button', { name: 'Previous week', exact: true }).click({ timeout: 4000 });
  }
  const record = { observedAt, weeks };
  closedRounds(record, observedAt);
  return record;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { chromium } = await import('playwright-core');
  const browser = await chromium.launch({ channel: 'chrome' });
  try {
    const page = await browser.newPage({ locale: 'en-US', timezoneId: 'UTC' });
    const data = await readDashboard(page, Math.floor(Date.now() / 1000));
    console.log(JSON.stringify(data));
    if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `rounds=${JSON.stringify(data)}\n`);
  } finally { await browser.close(); }
}
