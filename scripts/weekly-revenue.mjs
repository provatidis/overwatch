// Read the public dashboard in a normal browser and import the dated headlines for review.
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { closedRounds, lastClosed, roundDates, ROUND_COUNT } from '../lib/rounds.js';
import { saveRounds, serialize } from './rounds.mjs';

export const DASHBOARD = 'https://www.overtimemarkets.xyz/dashboard?tab=weekly';
const formatDay = t => new Date(t * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dollar = /^[−-]?\$(?:0|[1-9]\d{0,2}(?:,\d{3})*)$/;

function compareExport(saved, payload, now, { includeRevisions = false } = {}) {
  if (payload?.source !== DASHBOARD || payload.cutoff !== 'Monday 15:08 UTC to the next Monday' || !Array.isArray(payload.rounds) || payload.rounds.length !== ROUND_COUNT) throw new Error('Invalid weekly dashboard export');
  const weeks = payload.rounds.map(({ week, title, amount }) => {
    if (!Number.isSafeInteger(week)) throw new Error('Invalid week number');
    const { start, end } = roundDates(week);
    if (title !== `Week ${week} · ${formatDay(start)} – ${formatDay(end)}` || typeof amount !== 'string' || !dollar.test(amount)) throw new Error(`Invalid headline for round ${week}`);
    return [week, Number(amount.replace(/[,$]/g, '').replace('−', '-'))];
  });
  const { observedAt } = payload;
  const reading = { observedAt, weeks };
  const current = closedRounds(reading, now);
  const previous = new Map(closedRounds(saved, now).map(r => [r.week, r.revenue]));
  if (observedAt < saved.observedAt || current.at(-1).week !== lastClosed(observedAt)) throw new Error('Stale dashboard reading');
  if (!current.some(r => previous.has(r.week))) throw new Error('No overlap with saved rounds for verification');
  const changes = current.filter(r => previous.get(r.week) !== r.revenue);
  const revisions = changes.filter(r => previous.has(r.week));
  if (revisions.length && includeRevisions !== true) {
    const rounds = revisions.length === 1 ? 'round' : 'rounds';
    throw new Error(`Published revenue changed for ${rounds} ${revisions.map(r => r.week).join(', ')}. Verify the changes and use --review FILE --include-revisions.`);
  }
  return { reading, previous, changes, revisions };
}

export function importDashboardExport(saved, payload, now) {
  return compareExport(saved, payload, now).reading;
}

// Embedded verbatim in the bookmark. Read the selected public headline, scoped
// to the same section as its heading, before advancing to the next chart button.
export async function collectHeadlines(doc, source, observedAt, latest, count) {
  if (doc.location.href !== source) throw new Error(`Open ${source} in English first.`);
  const cutoff = 'Monday 15:08 UTC to the next Monday';
  if (!/Monday 15:08 UTC to the next Monday/i.test(doc.body.innerText.replace(/\s+/g, ' '))) throw new Error('Dashboard cutoff unavailable or changed.');
  // The official page puts incomplete-indexing and unpriced-collateral warnings
  // directly below the dashboard tab bar. Their presence invalidates the reading.
  const notice = doc.querySelector('[role="tablist"]')?.parentElement?.parentElement?.nextElementSibling;
  if (notice?.querySelector('i.icon--warning')) throw new Error('Dashboard reports incomplete data.');
  const rounds = [];
  for (let week = latest; week > latest - count; week--) {
    const button = doc.querySelector(`button[aria-label^="Week ${week} · "][aria-pressed]`);
    if (!button) throw new Error(`Round ${week} is unavailable. Reopen the Weekly tab at the latest week.`);
    const title = button.getAttribute('aria-label');
    button.click();
    let amount;
    for (let attempt = 0; attempt < 30 && !amount; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const heading = [...doc.querySelectorAll('h2')].find(el => el.innerText.trim().toLowerCase() === title.toLowerCase());
      let section = heading;
      for (let depth = 0; section && depth < 5; depth++, section = section.parentElement) {
        const text = section.innerText.replace(/\s+/g, ' ');
        if (!/\bWeek volume\b/i.test(text)) continue;
        if (/in progress/i.test(text)) throw new Error(`Round ${week} is still open.`);
        // The dashboard's information icon can appear as ě in copied text.
        amount = text.match(/Week volume\b.*?Active users\b.*?New users\b.*?Revenue\s*(?:ě\s*)?([−-]?\$(?:0|[1-9]\d{0,2}(?:,\d{3})*))(?=\s|$)/i)?.[1];
        break;
      }
    }
    if (!amount) throw new Error(`Missing public revenue headline for round ${week}.`);
    rounds.unshift({ week, title, amount });
  }
  return { source, cutoff, observedAt, rounds };
}

export function bookmarkHtml() {
  const run = async (collect, source, firstStart, count) => {
    try {
      const now = Math.floor(Date.now() / 1000);
      const latest = Math.floor((now - firstStart) / 604800);
      const result = await collect(document, source, now, latest, count);
      const url = URL.createObjectURL(new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `overtime-weeks-through-${latest}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (error) { window.alert(error.message); }
  };
  const code = `void (${run})(${collectHeadlines},${JSON.stringify(DASHBOARD)},${roundDates(1).start},${ROUND_COUNT})`;
  return `<!doctype html><meta charset="utf-8"><title>Overtime weekly revenue bookmark</title><p>Drag <a href="javascript:${encodeURIComponent(code)}">Collect Overtime weekly revenue</a> to your bookmarks bar.</p><p>Open the <a href="${DASHBOARD}">official weekly dashboard</a> in English, wait for the chart to load, then select the bookmark to download the closed weekly results.</p>`;
}

// Only --review can publish. Use the existing GitHub CLI login and a new
// branch at the remote main commit. No local changes or raw exports are sent.
function github(method, path, body) {
  const args = ['api', '--hostname', 'github.com', '--method', method, 'repos/provatidis/overwatch/' + path];
  if (body) args.push('--input', '-');
  return JSON.parse(execFileSync('gh', args, { input: body && JSON.stringify(body), encoding: 'utf8' }));
}

export function proposeReading(payload, now, api = github, options) {
  const base = api('GET', 'git/ref/heads/main').object.sha;
  const file = 'contents/data/rounds.json';
  const original = api('GET', file + '?ref=' + base);
  const saved = JSON.parse(Buffer.from(original.content, 'base64').toString('utf8'));
  const { reading, previous, changes, revisions } = compareExport(saved, payload, now, options);
  if (!changes.length) return 'No new closed rounds.';
  const through = reading.weeks.at(-1)[0];
  const suffix = revisions.length ? '-revisions-' + reading.observedAt : '';
  const branch = 'data/weekly-revenue-' + through + suffix;
  const title = `Review ${revisions.length ? 'revised ' : ''}Overtime revenue through round ${through}`;
  const content = Buffer.from(serialize({ ...saved, ...reading })).toString('base64');
  let committed = false;
  try {
    api('POST', 'git/refs', { ref: 'refs/heads/' + branch, sha: base });
  } catch (error) {
    // Resume exactly this interrupted proposal. Never modify a branch
    // that moved away from the original base or publish unrelated files.
    const ref = api('GET', 'git/ref/heads/' + branch);
    if (ref?.object?.sha !== base) {
      const diff = api('GET', 'compare/' + base + '...' + ref.object.sha);
      if (diff.status !== 'ahead' || diff.ahead_by !== 1 || diff.files?.length !== 1 ||
          diff.files[0].filename !== 'data/rounds.json' || diff.files[0].status !== 'modified') throw error;
      const existing = api('GET', file + '?ref=' + ref.object.sha);
      if (existing.content?.replace(/\s/g, '') !== content) throw new Error('Review the existing branch ' + branch);
      const open = api('GET', 'pulls?state=open&base=main&head=provatidis:' + branch);
      if (open.length) return open[0].html_url;
      committed = true;
    }
  }
  if (!committed) api('PUT', file, { message: title, content, branch, sha: original.sha });
  const body = 'Check these closed results against the [weekly dashboard](' + DASHBOARD + ').\n\n' +
    '| Round | Previous USD | Proposed USD |\n| --- | ---: | ---: |\n' +
    changes.map(({ week, revenue }) => `| ${week} | ${previous.get(week)?.toLocaleString('en-US') ?? 'New'} | ${revenue.toLocaleString('en-US')} |`).join('\n') +
    '\n\nReading taken ' + new Date(reading.observedAt * 1000).toISOString() + '. ' +
    (revisions.length ? 'Verify every revision before merging.' : 'All overlapping results agree with the prior reading.');
  return api('POST', 'pulls', { title, body, head: branch, base: 'main', draft: true }).html_url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, input, ...extra] = process.argv.slice(2);
  const includeRevisions = extra.length === 1 && extra[0] === '--include-revisions';
  if (mode === '--bookmark' && !input) console.log(bookmarkHtml());
  else if (mode === '--review' && input && (!extra.length || includeRevisions)) {
    const payload = JSON.parse(await readFile(input, 'utf8'));
    console.log(proposeReading(payload, Math.floor(Date.now() / 1000), github, { includeRevisions }));
  } else {
    if (extra.length || mode !== '--import' || !input) throw new Error('Usage: weekly-revenue.mjs --bookmark | --import FILE | --review FILE [--include-revisions]');
    const file = new URL('../data/rounds.json', import.meta.url);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    const now = Math.floor(Date.now() / 1000);
    const reading = importDashboardExport(saved, JSON.parse(await readFile(input, 'utf8')), now);
    const latest = saved.weeks.at(-1)[0];
    if (reading.weeks.at(-1)[0] > latest) {
      await saveRounds(file, { ...saved, ...reading });
      console.log(`Imported published revenue through round ${reading.weeks.at(-1)[0]}`);
    } else console.log(`Already current through round ${latest}`);
  }
}
