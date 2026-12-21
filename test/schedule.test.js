// Which scheduled starts take a reading. The rules are in lib/schedule.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PAGE_BUILD, dueSince, publishDue, refreshDue } from '../lib/schedule.js';

const at = iso => Date.parse(iso);
const names = ['revenue', 'buybacks', 'treasury', 'price', 'supply', 'betting', 'house', 'houseTransfers'];
// A snapshot taken at `iso`. `failed` names the sources that could not be read then, each with the
// time of its last good read, as scripts/snapshot.mjs records them.
const reading = (iso, failed = {}) => ({
  generatedAt: at(iso) / 1000,
  sources: Object.fromEntries(names.map(name => [name, name in failed
    ? { ok: false, asOf: failed[name] ? at(failed[name]) / 1000 : null }
    : { ok: true, asOf: at(iso) / 1000 }]))
});

test('a push or a manual start always takes a reading', () => {
  const current = reading('2026-12-17T10:58:00Z');
  for (const event of ['push', 'workflow_dispatch']) {
    assert.equal(refreshDue(current, at('2026-12-17T12:00:00Z'), event).run, true);
  }
  assert.equal(refreshDue(current, at('2026-12-17T12:00:00Z'), 'schedule').run, false);
});

test('a reading is due from 03:30 UTC each day', () => {
  assert.equal(dueSince(at('2026-12-18T03:29:59Z')), at('2026-12-17T03:30:00Z'));
  assert.equal(dueSince(at('2026-12-18T03:30:00Z')), at('2026-12-18T03:30:00Z'));
  assert.equal(dueSince(at('2026-12-18T23:59:59Z')), at('2026-12-18T03:30:00Z'));
});

test('the first scheduled start after 03:30 UTC takes the reading and the later ones do nothing', () => {
  const before = reading('2026-12-17T10:58:00Z');
  const early = refreshDue(before, at('2026-12-18T01:47:00Z'));
  assert.equal(early.run, false);
  assert.match(early.reason, /from 2026-12-17 10:58 UTC is complete\. The next one is due after 2026-12-18 03:30 UTC\./);
  const first = refreshDue(before, at('2026-12-18T03:41:20Z'));
  assert.equal(first.run, true);
  assert.match(first.reason, /from 2026-12-17 10:58 UTC and one has been due since 2026-12-18 03:30 UTC/);
  const after = reading('2026-12-18T03:43:00Z');
  for (const time of ['2026-12-18T05:52:00Z', '2026-12-18T23:58:00Z', '2026-12-19T01:44:00Z']) {
    assert.equal(refreshDue(after, at(time)).run, false, time);
  }
  assert.equal(refreshDue(after, at('2026-12-19T03:30:00Z')).run, true);
});

test('a start that arrives very late still gives its own date a reading', () => {
  // 23:06 UTC is the latest a scheduled reading has started so far.
  const late = reading('2026-12-17T23:06:00Z');
  assert.equal(refreshDue(late, at('2026-12-18T01:41:00Z')).run, false);
  assert.equal(refreshDue(late, at('2026-12-18T03:41:00Z')).run, true);
});

test('a reading taken before 03:30 UTC is taken again once the closed day has settled', () => {
  // A push at 00:22 UTC took one while DefiLlama was still filling in the day before.
  const pushed = reading('2026-12-18T00:22:00Z');
  assert.equal(refreshDue(pushed, at('2026-12-18T01:41:00Z')).run, false);
  assert.equal(refreshDue(pushed, at('2026-12-18T03:41:00Z')).run, true);
});

test('a source that failed is read again at the next start, whatever its date', () => {
  const now = at('2026-12-18T07:52:00Z');
  const cases = [
    { house: '2026-12-17T10:58:00Z' },                                 // last good the day before
    { house: '2026-12-18T03:43:00Z' },                                 // last good earlier today
    { price: null },                                                   // never read
    { supply: '2026-12-17T10:58:00Z', houseTransfers: '2026-12-17T10:58:00Z' }
  ];
  for (const failed of cases) {
    const due = refreshDue(reading('2026-12-18T05:44:00Z', failed), now);
    assert.equal(due.run, true, JSON.stringify(failed));
    assert.match(due.reason, new RegExp('is missing: ' + Object.keys(failed).join(', ') + '\\. Taking it again\\.'));
  }
  // Only a source marked as read counts as read.
  const unmarked = reading('2026-12-18T05:44:00Z');
  delete unmarked.sources.betting.ok;
  assert.equal(refreshDue(unmarked, now).run, true);
  unmarked.sources.betting = null;
  assert.equal(refreshDue(unmarked, now).run, true);
  // A full reading at the retry ends it.
  assert.equal(refreshDue(reading('2026-12-18T07:53:00Z'), at('2026-12-18T09:47:00Z')).run, false);
});

test('a missing or unreadable snapshot takes a reading', () => {
  const now = at('2026-12-18T12:00:00Z');
  const good = reading('2026-12-18T05:44:00Z');
  for (const snapshot of [null, {}, [], 'text', { generatedAt: good.generatedAt }, { ...good, sources: {} }, { ...good, generatedAt: '2026-12-18' }, { ...good, generatedAt: null }]) {
    assert.equal(refreshDue(snapshot, now).run, true, JSON.stringify(snapshot)?.slice(0, 60));
  }
});

test('a failed build of the page from the newest commit takes a reading to publish again', () => {
  const current = { run: false, reason: 'current' };
  const build = (conclusion, more = {}) => ({ path: PAGE_BUILD, status: 'completed', conclusion, created_at: '2026-12-18T05:48:00Z', ...more });
  for (const conclusion of ['failure', 'cancelled', 'timed_out', 'startup_failure']) {
    const due = publishDue(current, [build(conclusion)]);
    assert.equal(due.run, true, conclusion);
    assert.match(due.reason, new RegExp('ended as ' + conclusion));
  }
  // Built, still building, not listed, or a list that could not be read: the start stops.
  const quiet = [
    [build('success')],
    [build(null, { status: 'in_progress' })],
    [build(null, { status: 'queued' })],
    [],
    null,
    [null, { path: '.github/workflows/snapshot.yml', status: 'completed', conclusion: 'failure', created_at: '2026-12-18T05:49:00Z' }]
  ];
  for (const runs of quiet) assert.deepEqual(publishDue(current, runs), current);
  // A build that was run again counts by its latest attempt.
  const again = build('success', { created_at: '2026-12-18T06:10:00Z' });
  assert.equal(publishDue(current, [build('failure'), again]).run, false);
  assert.equal(publishDue(current, [again, build('failure', { created_at: '2026-12-18T06:20:00Z' })]).run, true);
  // A start that already takes a reading is left alone.
  const taking = { run: true, reason: 'due' };
  assert.equal(publishDue(taking, [build('failure')]), taking);
});

test('the first job writes its decision for the snapshot job', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'overwatch-due-'));
  const script = fileURLToPath(new URL('../scripts/due.mjs', import.meta.url));
  const output = path.join(dir, 'output');
  // A clean environment: under GitHub Actions the tests must not ask GitHub about page builds.
  const decide = async (snapshot, event = 'schedule') => {
    if (snapshot !== undefined) await writeFile(path.join(dir, 'latest.json'), typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot));
    await writeFile(output, '');
    const { stdout } = await promisify(execFile)(process.execPath, [script], {
      env: { PATH: process.env.PATH, OUT_DIR: dir, GITHUB_OUTPUT: output, GITHUB_EVENT_NAME: event }
    });
    return { written: await readFile(output, 'utf8'), stdout };
  };
  try {
    // A minute ahead, so the reading stays current even if 03:30 UTC passes while the script starts.
    const now = new Date(Date.now() + 60_000).toISOString();
    assert.equal((await decide(undefined)).written, 'run=true\n');                    // no snapshot yet
    assert.equal((await decide(reading(now))).written, 'run=false\n');
    assert.equal((await decide(reading(now), 'push')).written, 'run=true\n');
    assert.equal((await decide(reading(now, { house: null }))).written, 'run=true\n');
    const old = await decide(reading('2026-12-01T05:00:00Z'));
    assert.equal(old.written, 'run=true\n');
    assert.match(old.stdout, /The last reading is from 2026-12-01 05:00 UTC/);
    assert.equal((await decide('{"generatedAt": 17')).written, 'run=true\n');         // cut short
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the workflow asks for a start at least every two hours and reads only when the check says so', async () => {
  const workflow = await readFile(new URL('../.github/workflows/snapshot.yml', import.meta.url), 'utf8');
  const crons = [...workflow.matchAll(/- cron: '([^']+)'/g)].map(m => m[1]);
  assert.equal(crons.length, 1, 'one cron line');
  const cron = crons[0].match(/^(\d+) ([\d,]+) \* \* \*$/);
  assert.ok(cron, 'listed hours, every day');
  const hours = cron[2].split(',').map(Number);
  hours.forEach((hour, i) => assert.ok((hours[(i + 1) % hours.length] - hour + 24) % 24 <= 2, 'gap after ' + hour + ':00'));
  assert.notEqual(Number(cron[1]), 0, 'the top of the hour is the busiest time on GitHub');
  // The reading is skipped only when the first job said no, so that job failing can't cost the date.
  assert.match(workflow, /\n  snapshot:\n    needs: due\n(?:    #.*\n)*    if: \$\{\{ !cancelled\(\) && needs\.due\.outputs\.run != 'false' \}\}\n/);
  assert.doesNotMatch(workflow, /outputs\.run == 'true'/);
  assert.match(workflow, /run: node scripts\/due\.mjs/);
  assert.match(workflow, /\n  due:\n(?:    .*\n)*?      actions: read\n/, 'the first job may read the page builds');
  // Both jobs work from the newest commit on the branch, not the one that was newest at the start.
  assert.equal(workflow.match(/ref: \$\{\{ github\.ref \}\}/g)?.length, 2);
});

test('a failed or timed-out weekly spend check warns before the daily data is committed', async () => {
  const workflow = await readFile(new URL('../.github/workflows/snapshot.yml', import.meta.url), 'utf8');
  const steps = workflow.split('\n      - name: ');
  const rounds = steps.findIndex(step => /^        id: rounds$/m.test(step));
  assert.ok(rounds > 0, 'weekly spend step has an outcome');
  assert.match(steps[rounds], /^        continue-on-error: true$/m);
  assert.match(steps[rounds], /^        timeout-minutes: 2$/m);
  assert.match(steps[rounds], /^        run: timeout --kill-after=5s 100s node scripts\/rounds\.mjs$/m);
  assert.match(steps[rounds + 1], /^        if: \$\{\{ !cancelled\(\) && steps\.rounds\.outcome == 'failure' \}\}$/m);
  assert.match(steps[rounds + 1], /echo ['"]?::warning::/);
  assert.ok(steps.findIndex(step => step.startsWith('Commit data\n')) > rounds + 1);
});
