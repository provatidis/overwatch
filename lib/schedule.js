// GitHub starts this repository's scheduled runs hours late and can drop one, so the workflow asks
// for a start every two hours. This decides which of those starts takes a reading.
const DAY = 86_400_000;

// DefiLlama finishes a closed day's figures some time after midnight UTC. The one reading taken
// earlier, at 00:22 UTC on 16 Dec 2026, got a house result for the 15th that later changed. The
// readings at 03:49 and 05:13 UTC on other days already had the final figures.
export const SETTLE_MS = 3.5 * 3_600_000;

// GitHub builds the page from each commit on main, in this workflow of its own.
export const PAGE_BUILD = 'dynamic/pages/pages-build-deployment';
const FAILED_BUILD = ['failure', 'cancelled', 'timed_out', 'startup_failure'];

const stamp = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

// The latest 03:30 UTC that has passed. The day's reading is the first one taken after it.
export const dueSince = now => Math.floor((now - SETTLE_MS) / DAY) * DAY + SETTLE_MS;

export function refreshDue(snapshot, now = Date.now(), event = 'schedule') {
  if (event !== 'schedule') return { run: true, reason: `Started by ${event}, which always takes a reading.` };
  const since = dueSince(now);
  const taken = typeof snapshot?.generatedAt === 'number' ? snapshot.generatedAt * 1000 : NaN;
  const sources = Object.entries(snapshot?.sources ?? {});
  if (!Number.isFinite(taken) || !sources.length) return { run: true, since, reason: 'No readable snapshot. Taking a reading.' };
  if (taken < since) {
    return { run: true, since, reason: `The last reading is from ${stamp(taken)} and one has been due since ${stamp(since)}. Taking it.` };
  }
  // A source that failed keeps its earlier figures, and the day's row in the history goes without
  // them. Its own date can still be today's, from a run earlier in the day, so the flag decides.
  const failed = sources.filter(([, source]) => source?.ok !== true).map(([name]) => name);
  if (failed.length) {
    return { run: true, since, reason: `The reading from ${stamp(taken)} is missing: ${failed.join(', ')}. Taking it again.` };
  }
  return { run: false, since, reason: `The reading from ${stamp(taken)} is complete. The next one is due after ${stamp(since + DAY)}.` };
}

// A reading can reach main and still not reach the page: a failed build leaves the page on the
// earlier commit. A new reading makes a new commit, which GitHub builds again. `runs` are the
// workflow runs GitHub lists for the newest commit on main.
export function publishDue(due, runs) {
  if (due.run) return due;
  const build = (Array.isArray(runs) ? runs : []).filter(run => run?.path === PAGE_BUILD)
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0];
  // No build listed, one still going, or one that succeeded: nothing to do.
  if (!build || build.status !== 'completed' || !FAILED_BUILD.includes(build.conclusion)) return due;
  return { ...due, run: true, reason: `GitHub's build of the page from the newest commit ended as ${build.conclusion}. Taking a reading to publish again.` };
}
