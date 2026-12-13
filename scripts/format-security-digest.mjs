import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { summaryStatus } from '#scripts/format-security-report.mjs';

export const STALE_PULL_REQUEST_DAYS = 14;

const DAY_MS = 86_400_000;

/**
 * Escapes the three characters Slack mrkdwn treats as markup.
 *
 * @param {string} value Untrusted text, such as a pull request title.
 * @returns {string} The text with `&`, `<` and `>` replaced by Slack entities.
 */
function escapeSlack(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * Counts whole days between an ISO timestamp and a reference time.
 *
 * @param {string} timestamp An ISO 8601 date-time from the GitHub CLI output.
 * @param {Date} now The reference time.
 * @returns {number} Whole days elapsed, or 0 for a timestamp in the future.
 * @throws {Error} When the timestamp cannot be parsed as a date.
 */
function daysSince(timestamp, now) {
  const time = Date.parse(timestamp);
  if (Number.isNaN(time)) {
    throw new Error(`invalid timestamp in digest input: ${timestamp}`);
  }
  return Math.max(0, Math.floor((now.getTime() - time) / DAY_MS));
}

/**
 * Builds the weekly security digest as a Slack message payload.
 *
 * The digest is always produced, including when the Dependabot queue is empty and no scan
 * has run, so a silent week is distinguishable from a missing digest. The last scan line gives
 * the status of the report that scan saved (PASS, FAIL or INVALID), not the run conclusion: a
 * scheduled scan with findings stays green once Slack accepted its report.
 *
 * @param {{
 *   now: Date,
 *   pulls: Array<{ number: number, title: string, url: string, createdAt: string }>,
 *   lastRun: { url: string, createdAt: string } | null,
 *   summary: string | null,
 * }} input The open Dependabot pull requests, the last completed dependency scan run on main,
 *   and the summary that run saved, or `null` when it saved none.
 * @returns {{ text: string }} A payload for the Slack incoming webhook.
 * @throws {Error} When a pull request timestamp is not a valid date, or the saved summary has no
 *   status headline.
 */
export function formatSecurityDigest({ now, pulls, lastRun, summary }) {
  const aged = pulls.map((pull) => ({ ...pull, days: daysSince(pull.createdAt, now) }));
  const stale = aged.filter((pull) => pull.days >= STALE_PULL_REQUEST_DAYS);
  const lines = [
    `*Weekly security digest* ${now.toISOString().slice(0, 10)}`,
    `Dependabot queue: ${pulls.length} open, ` +
      `${stale.length} stale (${STALE_PULL_REQUEST_DAYS}+ days)`,
  ];
  for (const pull of stale) {
    lines.push(`• <${pull.url}|#${pull.number}> ${escapeSlack(pull.title)} (${pull.days} days)`);
  }
  if (lastRun === null) {
    lines.push('Last dependency scan: none recorded');
  } else {
    const date = lastRun.createdAt.slice(0, 10);
    const status = summary === null ? 'no saved report' : summaryStatus(summary);
    lines.push(`Last dependency scan: ${status} on ${date} <${lastRun.url}|run>`);
  }
  return { text: lines.join('\n') };
}

/**
 * Reads the GitHub CLI JSON files and the saved scan summary, and prints the Slack payload to
 * stdout.
 *
 * @param {string[]} args `<pulls.json> <runs.json> <security-summary.txt>`: `gh pr list` and
 *   `gh run list` output, and the summary downloaded from that run, absent when it saved none.
 * @throws {Error} When an argument is missing or a file is not valid JSON.
 */
function main(args) {
  const [pullsPath, runsPath, summaryPath] = args;
  if (pullsPath === undefined || runsPath === undefined || summaryPath === undefined) {
    throw new Error(
      'usage: format-security-digest.mjs <pulls.json> <runs.json> <security-summary.txt>',
    );
  }
  const pulls = JSON.parse(readFileSync(pullsPath, 'utf8'));
  const runs = JSON.parse(readFileSync(runsPath, 'utf8'));
  const summary = existsSync(summaryPath) ? readFileSync(summaryPath, 'utf8') : null;
  const payload = formatSecurityDigest({
    now: new Date(),
    pulls,
    lastRun: runs[0] ?? null,
    summary,
  });
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2));
}
