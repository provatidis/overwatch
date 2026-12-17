// The first job of the workflow. It tells the snapshot job whether this start takes a reading.
// The rules are in lib/schedule.js.
//
// Env: OUT_DIR to read the snapshot from somewhere else, as in scripts/snapshot.mjs. In GitHub
// Actions, GH_TOKEN + GITHUB_REPOSITORY to see whether GitHub built the page from the newest commit.

import { execFileSync } from 'node:child_process';
import { appendFile, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { publishDue, refreshDue } from '../lib/schedule.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UA = 'overwatch-snapshot (+https://github.com/provatidis/overwatch)';
const env = process.env;

async function pageBuilds() {
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/actions/runs?head_sha=${sha}&per_page=100`, {
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': UA
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from api.github.com`);
  return (await res.json()).workflow_runs;
}

async function decide() {
  const file = path.join(path.resolve(env.OUT_DIR || path.join(ROOT, 'data')), 'latest.json');
  const snapshot = await readFile(file, 'utf8').then(JSON.parse).catch(() => null);
  const due = refreshDue(snapshot, Date.now(), env.GITHUB_EVENT_NAME || 'schedule');
  if (due.run || env.GITHUB_ACTIONS !== 'true') return due;
  try {
    return publishDue(due, await pageBuilds());
  } catch (e) {
    // The reading itself is current, so this start stops and the next one asks again.
    console.log(`::warning::Could not see whether the page was built: ${e.message}`);
    return due;
  }
}

// If the check itself breaks, take a reading. An extra one replaces the day's row; a missed one
// leaves the date without a reading for good.
const due = await decide().catch(e => ({ run: true, reason: `Could not decide (${e.message}). Taking a reading.` }));
console.log(due.reason);
if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, `run=${due.run}\n`);
if (env.GITHUB_STEP_SUMMARY) await appendFile(env.GITHUB_STEP_SUMMARY, due.reason + '\n');
