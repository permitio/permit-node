/*
 * Posts permit-node's Slack notices. Node 24 runs it as is, stripping the types:
 * `node scripts/slack-notify.ts`. It uses no package at run time.
 *
 * SLACK_NOTICE picks the notice and its webhook:
 * - weekly (SECURITY_SLACK_WEBHOOK_URL): the scheduled security scan. AUDIT_DIR,
 *   SCANNED_NODE_VERSIONS, AUDIT_RESULT, GITLEAKS_RESULT, GITLEAKS_FINDINGS, TRUFFLEHOG_RESULT,
 *   TRUFFLEHOG_VERIFIED and DEPENDABOT_FILE. It posts an ALERT or a NOTICE, or nothing when
 *   every scan completed with nothing to report.
 * - verified-secrets (SECURITY_SLACK_WEBHOOK_URL): LOCATIONS_FILE, TruffleHog's
 *   `--results=verified --json` output. It posts the detector, file, line and commit of each
 *   secret, never the secret, and nothing when there is none.
 * - rnd (SLACK_WEBHOOK_URL): SUBJECT, RESULT, DETAILS and DETAILS_URL, as one line.
 * GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_SHA and GITHUB_REF_NAME come
 * from the runner.
 *
 * Each run prints one ::notice::, ::warning:: or ::error:: line. It exits 0 when it posted, had
 * nothing to post, or found no webhook; 1 when Slack refused the post, the webhook is not a Slack
 * webhook URL, or a weekly ALERT found no webhook; 2 when an input is missing or invalid. A weekly
 * NOTICE that finds no webhook leaves a warning. The webhook is never printed.
 */

import {
  describeError,
  type Env,
  type Fetch,
  NoticeError,
  parseWebhookUrl,
  postToSlack,
  runContext,
  type SlackPayload,
} from '#scripts/slack/post.ts';
import { buildRndPayload, readRndNotice } from '#scripts/slack/rnd.ts';
import {
  assess,
  buildVerifiedSecretsPayload,
  buildWeeklyPayload,
  type Level,
  readSecretLocations,
  readWeeklyRun,
} from '#scripts/slack/security.ts';

export interface Io {
  readonly env: Env;
  readonly fetch: Fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
  readonly log: (line: string) => void;
}

const NOTICE_NAMES = ['weekly', 'verified-secrets', 'rnd'] as const;
type Notice = (typeof NOTICE_NAMES)[number];

/** Each notice's webhook secret, and how the log names the notice. */
const NOTICES: Readonly<Record<Notice, { readonly secret: string; readonly label: string }>> = {
  weekly: { secret: 'SECURITY_SLACK_WEBHOOK_URL', label: 'weekly security notice' },
  'verified-secrets': { secret: 'SECURITY_SLACK_WEBHOOK_URL', label: 'verified-secrets notice' },
  rnd: { secret: 'SLACK_WEBHOOK_URL', label: 'R&D notice' },
};

type AnnotationKind = 'notice' | 'warning' | 'error';

/** How a run that finds no webhook ends: its log line's kind and its exit code. */
interface Unposted {
  readonly kind: AnnotationKind;
  readonly code: 0 | 1;
}

const SKIPPED: Unposted = { kind: 'notice', code: 0 };

/** An ALERT fails the run, so a missing secret cannot make a real alert disappear. */
const WEEKLY_UNPOSTED: Readonly<Record<Exclude<Level, 'NOTHING'>, Unposted>> = {
  ALERT: { kind: 'error', code: 1 },
  NOTICE: { kind: 'warning', code: 0 },
};

/** What to post and how the run ends with no webhook, or why nothing is posted. */
type Built =
  | { readonly payload: SlackPayload; readonly posted: string; readonly unposted: Unposted }
  | { readonly nothing: string };

/**
 * A workflow command, with the characters that would end it escaped.
 *
 * @param kind - notice, warning or error.
 * @param message - What happened.
 * @returns For example `::notice::Posted the R&D notice to Slack.`
 */
function annotation(kind: AnnotationKind, message: string): string {
  const data = message.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return `::${kind}::${data}`;
}

function noticeOf(env: Env): Notice {
  const notice = NOTICE_NAMES.find((known) => known === env['SLACK_NOTICE']);
  if (notice === undefined) {
    throw new NoticeError('input', `SLACK_NOTICE is not one of ${NOTICE_NAMES.join(', ')}.`);
  }
  return notice;
}

async function build(notice: Notice, io: Io): Promise<Built> {
  const context = runContext(io.env);
  const { label } = NOTICES[notice];
  if (notice === 'rnd') {
    const payload = buildRndPayload(context, readRndNotice(io.env));
    return { payload, posted: label, unposted: SKIPPED };
  }
  if (notice === 'verified-secrets') {
    const locations = await readSecretLocations(io.env);
    if (locations.length === 0) {
      return { nothing: 'TruffleHog verified no secret, so no Slack message was posted.' };
    }
    const payload = buildVerifiedSecretsPayload(context, locations);
    return { payload, posted: label, unposted: SKIPPED };
  }
  const run = await readWeeklyRun(io.env, context, io.now());
  const { level } = assess(run);
  if (level === 'NOTHING') {
    return { nothing: 'Nothing to report; no Slack message was posted.' };
  }
  return {
    payload: buildWeeklyPayload(run),
    posted: `${label} (${level})`,
    unposted: WEEKLY_UNPOSTED[level],
  };
}

async function send(notice: Notice, built: Built, io: Io): Promise<number> {
  if ('nothing' in built) {
    io.log(annotation('notice', built.nothing));
    return 0;
  }
  const { secret, label } = NOTICES[notice];
  const raw = io.env[secret]?.trim() ?? '';
  if (raw === '') {
    const { kind, code } = built.unposted;
    io.log(annotation(kind, `${secret} is not set, so the ${built.posted} was not posted.`));
    return code;
  }
  const webhook = parseWebhookUrl(raw);
  if (webhook === null) {
    io.log(
      annotation(
        'error',
        `${secret} is not a Slack incoming webhook URL (https://hooks.slack.com/services/...), ` +
          `so the ${label} was not posted.`,
      ),
    );
    return 1;
  }
  await postToSlack(webhook, built.payload, { fetch: io.fetch, sleep: io.sleep, secret });
  io.log(annotation('notice', `Posted the ${built.posted} to Slack.`));
  return 0;
}

/**
 * Builds the notice SLACK_NOTICE names and posts it.
 *
 * @param io - The environment, fetch, sleep, clock and log to use.
 * @returns The exit code: 0 posted, nothing to post or no webhook; 1 not posted, or a weekly
 *   ALERT with no webhook; 2 bad input.
 */
export async function main(io: Io): Promise<number> {
  let label = 'Slack notice';
  try {
    const notice = noticeOf(io.env);
    ({ label } = NOTICES[notice]);
    return await send(notice, await build(notice, io), io);
  } catch (error) {
    if (error instanceof NoticeError && error.reason === 'input') {
      io.log(annotation('error', error.message));
      return 2;
    }
    if (error instanceof NoticeError) {
      io.log(annotation('error', `The ${label} was not posted: ${error.message}`));
      return 1;
    }
    io.log(annotation('error', `The ${label} failed unexpectedly: ${describeError(error)}.`));
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await main({
    env: process.env,
    fetch: (url, init) => fetch(url, init),
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    now: () => new Date(),
    log: (line) => {
      console.log(line);
    },
  });
}
