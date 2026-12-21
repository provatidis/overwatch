import test from 'node:test';
import assert from 'node:assert/strict';
import { lastClosed, roundDates } from '../lib/rounds.js';
import { DASHBOARD, proposeReading, bookmarkHtml, collectHeadlines, importDashboardExport } from '../scripts/weekly-revenue.mjs';

const last = 135;
const saved = { observedAt: roundDates(last - 1).end, weeks: Array.from({ length: 18 }, (_, i) => [last - 18 + i, 1000 + i]) };
const now = roundDates(last).end;
const weeks = [...saved.weeks.slice(1), [last, -301]];
const label = timestamp => new Date(timestamp * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
function screen(week, revenue) {
  const { start, end } = roundDates(week);
  return { week, title: `Week ${week} · ${label(start)} – ${label(end)}`, amount: `${revenue < 0 ? '−' : ''}$${Math.abs(revenue).toLocaleString('en-US')}` };
}
const cutoff = 'Monday 15:08 UTC to the next Monday';
const exported = () => ({ source: DASHBOARD, observedAt: now, cutoff, rounds: weeks.map(([n, r]) => screen(n, r)) });
test('a dashboard export returns the complete, dated whole-dollar series', () => {
  assert.deepEqual(importDashboardExport(saved, exported(), now), { observedAt: now, weeks });
  const retried = { ...saved, ...importDashboardExport(saved, exported(), now) };
  assert.deepEqual(importDashboardExport(retried, exported(), now + 86400).weeks, weeks);
});

test('rejects altered prior results, invalid amounts, wrong dates, gaps, stale and future exports', () => {
  for (const change of [r => r.source += '.example', r => r.cutoff = '', r => r.rounds[0].amount = '$1', r => r.rounds.at(-1).title += ' today',
    r => r.rounds.at(-1).amount = '$1.23M', r => r.rounds.pop(), r => r.rounds[2] = r.rounds[1], r => r.observedAt--, r => r.observedAt++]) {
    const data = exported(); change(data);
    assert.throws(() => importDashboardExport(saved, data, now));
  }
  const data = exported(); data.rounds.at(-1).amount = '$0';
  assert.equal(importDashboardExport(saved, data, now).weeks.at(-1)[1], 0);
});

// Model the accessibility labels, selected heading and visible KPI block used
// by the official weekly component. No network or browser session is required.
function dashboardDoc(rounds, status = '') {
  let selected;
  return {
    location: { href: DASHBOARD }, body: { innerText: cutoff },
    querySelector(selector) {
      const row = rounds.find(row => selector.includes(`Week ${row.week} · `));
      return row && { getAttribute: () => row.title, click: () => { selected = row; } };
    },
    querySelectorAll: () => [{ innerText: selected.title, parentElement: { innerText: `${selected.title} ${status} WEEK VOLUME $170K ACTIVE USERS 92 NEW USERS 5 REVENUE ${selected.amount}` } }]
  };
}

test('one bookmark collects sequential selected headlines and blocks the wrong origin or an open round', async () => {
  const rounds = exported().rounds.slice(-2);
  const doc = dashboardDoc(rounds);
  const result = await collectHeadlines(doc, DASHBOARD, now, last, 2);
  assert.deepEqual(result, { source: DASHBOARD, observedAt: now, cutoff, rounds });
  await assert.rejects(() => collectHeadlines(dashboardDoc(rounds, 'In progress'), DASHBOARD, now, last, 2), /still open/);
  const incomplete = dashboardDoc(rounds);
  incomplete.querySelector = () => ({ parentElement: { parentElement: { nextElementSibling: { querySelector: () => ({}) } } } });
  await assert.rejects(() => collectHeadlines(incomplete, DASHBOARD, now, last, 2), /incomplete data/);
  doc.location.href = 'https://other.invalid/dashboard?tab=weekly';
  await assert.rejects(() => collectHeadlines(doc, DASHBOARD, now, last, 2), /Open https/);
  const href = bookmarkHtml().match(/href="javascript:([^"<>]+)"/)[1];
  assert.doesNotThrow(() => Function(decodeURIComponent(href)));
  assert.equal(Math.floor((now - roundDates(1).start) / 604800), lastClosed(now));
});

test('review command only proposes validated numbers on a new branch, retaining the remote chain cache', () => {
  const remote = { ...saved, cache: { prior: 1 }, receipts: { prior: 2 } };
  const writes = [];
  function api(method, path, body) {
    if (method === 'GET') {
      if (path === 'git/ref/heads/main') return { object: { sha: 'base' } };
      assert.equal(path, 'contents/data/rounds.json?ref=base');
      return { sha: 'original', content: Buffer.from(JSON.stringify(remote)).toString('base64') };
    }
    writes.push({ method, path, body });
    return { html_url: 'review' };
  }
  const bad = exported();
  bad.rounds[1].amount = '$0';
  assert.throws(() => proposeReading(bad, now, api));
  assert.equal(writes.length, 0);
  assert.equal(proposeReading({ ...exported(), extra: 'untrusted' }, now, api), 'review');
  assert.deepEqual(writes.map(r => [r.method, r.path]), [
    ['POST', 'git/refs'], ['PUT', 'contents/data/rounds.json'], ['POST', 'pulls']
  ]);
  assert.equal(writes[0].body.ref, 'refs/heads/data/weekly-revenue-135');
  assert.equal(writes[1].body.branch, writes[2].body.head);
  assert.equal(writes[1].body.sha, 'original');
  assert.equal(writes[2].body.draft, true);
  assert.equal(writes[2].body.base, 'main');
  const next = JSON.parse(Buffer.from(writes[1].body.content, 'base64'));
  assert.deepEqual(next, { ...remote, weeks, observedAt: now });
  Object.assign(remote, next);
  assert.equal(proposeReading(exported(), now, api), 'No new closed rounds.');
  assert.equal(writes.length, 3);
});

test('retry an interrupted proposal without publishing unrelated changes or opening a duplicate', () => {
  let sha = 'base', content, open = [], extra = false, uploads = 0;
  const api = (method, path, body) => {
    if (path === 'git/ref/heads/main') return { object: { sha: 'base' } };
    if (path === 'contents/data/rounds.json?ref=base') return { sha: 'blob', content: Buffer.from(JSON.stringify({ ...saved, cache: {} })).toString('base64') };
    if (path === 'git/refs') throw new Error('branch exists');
    if (path.startsWith('git/ref/heads/')) return { object: { sha } };
    if (path.startsWith('compare/')) {
      const files = [{ filename: 'data/rounds.json', status: 'modified' }];
      if (extra) files.push({ filename: 'app.js' });
      return { status: 'ahead', ahead_by: 1, files };
    }
    if (path === 'contents/data/rounds.json?ref=commit') return { content };
    if (method === 'PUT') { uploads++; content = body.content; sha = 'commit'; return; }
    if (path.startsWith('pulls?')) return open;
    if (path === 'pulls') {
      if (!open) throw new Error('unavailable');
      assert.equal(open.length, 0);
      open.push({ html_url: 'created' });
      return open[0];
    }
    assert.fail(path);
  };
  open = null;
  assert.throws(() => proposeReading(exported(), now, api), /unavailable/);
  open = [];
  extra = true;
  assert.throws(() => proposeReading(exported(), now, api), /branch exists/);
  extra = false;
  assert.equal(proposeReading(exported(), now, api), 'created');
  assert.equal(proposeReading(exported(), now, api), 'created');
  assert.equal(uploads, 1);
});
