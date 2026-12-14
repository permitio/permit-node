/*
 * The R&D channel's notice: one line in the standard format,
 * `permit-node <SUBJECT>: <RESULT>. <DETAILS>. <run link>`, for a release, the reference
 * pages, CI on main or API contract drift.
 */

import {
  cut,
  type Env,
  escapeInline,
  escapeMrkdwn,
  type JobResult,
  jobResult,
  NoticeError,
  parseHttps,
  required,
  type RunContext,
  section,
  slackLink,
  type SlackPayload,
  visibleText,
} from '#scripts/slack/post.ts';

const SUBJECT_MAX_CHARS = 100;
const DETAILS_MAX_CHARS = 500;
const HTTPS_URL = /https:\/\/[^\s<>|]+/gu;
const TRAILING_PUNCTUATION = /[.,;:!?)\]'"]+$/u;

const RESULT_ICON: Readonly<Record<JobResult, string>> = {
  success: ':white_check_mark:',
  failure: ':x:',
  cancelled: ':white_circle:',
  skipped: ':white_circle:',
};

export interface RndNotice {
  /** What the notice is about, such as `release 3.0.0` or `CI on main`. */
  readonly subject: string;
  readonly result: JobResult;
  /** Plain text; empty when there is nothing to add. */
  readonly details: string;
  /** The link in place of the run's, or null for the run. */
  readonly detailsUrl: URL | null;
}

/**
 * Reads the R&D notice's inputs: SUBJECT, RESULT, and the optional DETAILS and DETAILS_URL.
 *
 * @param env - The environment.
 * @returns The notice.
 * @throws {NoticeError} When SUBJECT or RESULT is missing, RESULT is not a job result, or
 *   DETAILS_URL is set but not an https URL.
 */
export function readRndNotice(env: Env): RndNotice {
  const subject = required(env, 'SUBJECT');
  const result = jobResult(env, 'RESULT');
  const details = env['DETAILS'] ?? '';
  const rawUrl = env['DETAILS_URL'] ?? '';
  const detailsUrl = rawUrl === '' ? null : parseHttps(rawUrl);
  if (rawUrl !== '' && detailsUrl === null) {
    throw new NoticeError('input', 'DETAILS_URL is not an https URL.');
  }
  return { subject, result, details, detailsUrl };
}

/**
 * Plain text made inert in Slack mrkdwn, with each bare https URL in it made a link. The text is
 * kept on one line, cut at 500 characters, and a final period is dropped so the notice can end
 * the sentence itself. A URL that runs into the cut stays text, since its end is lost.
 *
 * @param details - Untrusted plain text.
 * @returns The escaped text with its links.
 */
export function linkifyDetails(details: string): string {
  const whole = visibleText(details).replace(/\.$/u, '');
  const visible = cut(whole, DETAILS_MAX_CHARS);
  const parts: string[] = [];
  let done = 0;
  for (const match of visible.matchAll(HTTPS_URL)) {
    const runsIntoCut = visible !== whole && match.index + match[0].length === visible.length;
    const raw = match[0].replace(TRAILING_PUNCTUATION, '');
    const url = runsIntoCut ? null : parseHttps(raw);
    if (url !== null) {
      parts.push(escapeInline(visible.slice(done, match.index)), slackLink(url, escapeInline(raw)));
      done = match.index + raw.length;
    }
  }
  parts.push(escapeInline(visible.slice(done)));
  return parts.join('');
}

/**
 * The R&D notice: `<icon> permit-node <SUBJECT>: <RESULT>. <DETAILS>. <run link>`, with ✅ for
 * success, ❌ for failure and ⚪ for cancelled or skipped.
 *
 * @param context - The run; its repository's name leads the line.
 * @param notice - The notice.
 * @returns The Slack payload.
 */
export function buildRndPayload(context: RunContext, notice: RndNotice): SlackPayload {
  const project = escapeMrkdwn(context.repo.split('/').at(-1) ?? context.repo);
  const subject = escapeMrkdwn(notice.subject, SUBJECT_MAX_CHARS);
  const details = linkifyDetails(notice.details);
  const link =
    notice.detailsUrl === null
      ? slackLink(context.runUrl, 'View the run')
      : slackLink(notice.detailsUrl, 'View details');
  const line = [
    `${RESULT_ICON[notice.result]} ${project} ${subject}: ${notice.result}.`,
    ...(details === '' ? [] : [`${details}.`]),
    link,
  ].join(' ');
  return { text: line, blocks: [section(line)], unfurl_links: false, unfurl_media: false };
}
