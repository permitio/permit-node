/*
 * Posting to a Slack incoming webhook, ported from permitio/docs
 * `.github/scripts/security-slack.ts`: the webhook check, the escaping of untrusted text, the
 * post with its retries, the run context, and the environment readers every notice shares.
 * Node runs it as is, stripping the types; it needs no package.
 */

export const SLACK_TIMEOUT_MS = 10_000;
const SLACK_ATTEMPTS = 3;
const SLACK_RETRY_DELAY_MS = 2000;
/** The longest a 429's Retry-After makes the next attempt wait. */
export const SLACK_MAX_RETRY_AFTER_MS = 30_000;
const SLACK_WEBHOOK_HOST = 'hooks.slack.com';
const SLACK_WEBHOOK_PATH_PREFIX = '/services/';
/*
 * Slack answers a refused post with a short code such as `invalid_token`. Any other body, such
 * as a proxy's error page, could echo the request URL, which is the credential.
 */
const SLACK_ERROR_CODE = /^[a-z_]{1,64}$/u;
/** A section's text holds at most 3000 characters; this leaves room for a closing line. */
const SECTION_MAX_CHARS = 2900;
const VALUE_MAX_CHARS = 100;

export const JOB_RESULTS = ['success', 'failure', 'cancelled', 'skipped'] as const;
export type JobResult = (typeof JOB_RESULTS)[number];

export interface MrkdwnText {
  readonly type: 'mrkdwn';
  readonly text: string;
}

export type Block =
  | { readonly type: 'section'; readonly text: MrkdwnText }
  | { readonly type: 'section'; readonly fields: readonly MrkdwnText[] }
  | { readonly type: 'context'; readonly elements: readonly MrkdwnText[] };

export interface SlackPayload {
  /** The notification's text, and what clients that show no blocks show. */
  readonly text: string;
  readonly blocks: readonly Block[];
  readonly unfurl_links: false;
  readonly unfurl_media: false;
}

/**
 * A notice that was not built or not posted. `input`: an input is missing or invalid. `post`:
 * Slack did not take the notice, or the webhook is not Slack's. The message says which input or
 * what Slack answered, and never holds a webhook.
 */
export class NoticeError extends Error {
  override name = 'NoticeError';
  readonly reason: 'input' | 'post';

  constructor(reason: 'input' | 'post', message: string) {
    super(message);
    this.reason = reason;
  }
}

export type Env = Readonly<Record<string, string | undefined>>;

const WHITESPACE_CONTROLS = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}]/gu;
const MRKDWN_FORMATTING = /[`*_~]/gu;
const BACKTICK_LOOKALIKE = '\u2019';
const MRKDWN_LOOKALIKES: Readonly<Record<string, string>> = {
  '`': BACKTICK_LOOKALIKE,
  '*': '\u2217',
  _: '\uFF3F',
  '~': '\uFF5E',
};
const BROADCAST_MENTION = /@(?<mention>channel|here|everyone)/giu;

/**
 * Keeps untrusted text on one line and drops what Slack would not show: line breaks and tabs
 * become one space, so the text cannot start a line of its own, and other control and format
 * characters (bidi overrides, zero-width) are dropped.
 *
 * @param value - Untrusted text.
 * @returns The visible text, trimmed.
 */
export function visibleText(value: string): string {
  return value.replaceAll(WHITESPACE_CONTROLS, ' ').replaceAll(INVISIBLE_CHARS, '').trim();
}

/**
 * Cuts text at `maxChars` code points, marking the cut with an ellipsis.
 *
 * @param value - Text to cut.
 * @param maxChars - The most code points to keep.
 * @returns The text, or its first `maxChars` code points and `…`.
 */
export function cut(value: string, maxChars: number): string {
  const chars = [...value];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : value;
}

/**
 * Makes text that is already on one line inert: `&`, `<` and `>` become entities, so
 * `<!channel>` and `<url|label>` neither ping nor link, and `@channel`, `@here` and `@everyone`
 * get a zero-width space after the `@`.
 *
 * @param value - Visible, cut text.
 * @returns The text, with nothing Slack reads as a link or a mention.
 */
function entities(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll(BROADCAST_MENTION, '@\u200B$<mention>');
}

/**
 * Makes text inert in Slack mrkdwn without cutting it: {@link entities}, and `` ` ``, `*`, `_`
 * and `~` become lookalikes, so the text cannot format itself.
 *
 * @param value - Visible text, already cut.
 * @returns The escaped text.
 */
export function escapeInline(value: string): string {
  return entities(value).replaceAll(MRKDWN_FORMATTING, (char) => MRKDWN_LOOKALIKES[char] ?? char);
}

/**
 * Untrusted text, kept on one line, cut at `maxChars`, and made inert in Slack mrkdwn: it can
 * neither ping, nor link, nor format itself.
 *
 * @param value - Untrusted text.
 * @param maxChars - The most code points to keep before escaping.
 * @returns The escaped text.
 */
export function escapeMrkdwn(value: string, maxChars = VALUE_MAX_CHARS): string {
  return escapeInline(cut(visibleText(value), maxChars));
}

/**
 * Untrusted text as an inline code span. Slack does not format the text of a code span, so `_`,
 * `*` and `~` stay as they are and `string_decoder` reads as it is spelled; a backtick, which
 * would close the span, becomes a lookalike.
 *
 * @param value - Untrusted text.
 * @param maxChars - The most code points to keep before escaping.
 * @returns The text between backticks.
 */
export function codeSpan(value: string, maxChars = VALUE_MAX_CHARS): string {
  const inert = entities(cut(visibleText(value), maxChars));
  return `\`${inert.replaceAll('`', BACKTICK_LOOKALIKE)}\``;
}

/**
 * A Slack link to an https URL. `<`, `>` and `|`, which would end the link, are percent-encoded,
 * and `&` becomes its entity.
 *
 * @param url - The link target; only https is linked.
 * @param label - The link text, already escaped.
 * @returns `<url|label>`.
 * @throws {NoticeError} When the URL is not https.
 */
export function slackLink(url: URL, label: string): string {
  if (url.protocol !== 'https:') {
    throw new NoticeError('input', `A link must be an https URL, not ${url.protocol}`);
  }
  const target = url.href
    .replaceAll('<', '%3C')
    .replaceAll('>', '%3E')
    .replaceAll('|', '%7C')
    .replaceAll('&', '&amp;');
  return `<${target}|${label}>`;
}

/**
 * Parses an https URL.
 *
 * @param raw - Untrusted text.
 * @returns The URL, or null when the text is not an https URL.
 */
export function parseHttps(raw: string): URL | null {
  if (!URL.canParse(raw)) {
    return null;
  }
  const url = new URL(raw);
  return url.protocol === 'https:' ? url : null;
}

/**
 * The plural or singular form, after the count.
 *
 * @param count - How many.
 * @param one - The singular noun.
 * @param many - The plural noun.
 * @returns For example `1 finding` or `2 findings`.
 */
export function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/**
 * The lines that fit in one section, up to `maxLines`, then how many were left out.
 *
 * @param lines - The lines, in order.
 * @param maxLines - The most lines to keep.
 * @returns The kept lines, joined, and `…and N more.` when some were left out.
 */
export function fitLines(lines: readonly string[], maxLines: number): string {
  const kept: string[] = [];
  let length = 0;
  for (const line of lines.slice(0, maxLines)) {
    if (length + line.length + 1 > SECTION_MAX_CHARS - 40) {
      break;
    }
    kept.push(line);
    length += line.length + 1;
  }
  const left = lines.length - kept.length;
  return left > 0 ? [...kept, `…and ${left} more.`].join('\n') : kept.join('\n');
}

export function section(text: string): Block {
  return { type: 'section', text: { type: 'mrkdwn', text } };
}

// ---------------------------------------------------------------------------
// The environment

/**
 * Reads a variable that must be set.
 *
 * @param env - The environment.
 * @param name - The variable.
 * @returns Its value.
 * @throws {NoticeError} When it is unset or empty.
 */
export function required(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') {
    throw new NoticeError('input', `${name} is not set.`);
  }
  return value;
}

function matching(env: Env, name: string, pattern: RegExp): string {
  const value = required(env, name);
  if (!pattern.test(value)) {
    throw new NoticeError('input', `${name} is not in the expected form.`);
  }
  return value;
}

/**
 * Reads a job's result, as `needs.<job>.result` gives it.
 *
 * @param env - The environment.
 * @param name - The variable.
 * @returns success, failure, cancelled or skipped.
 * @throws {NoticeError} When it is unset or another value.
 */
export function jobResult(env: Env, name: string): JobResult {
  const value = required(env, name);
  const result = JOB_RESULTS.find((known) => known === value);
  if (result === undefined) {
    throw new NoticeError(
      'input',
      `${name} is "${cut(visibleText(value), 40)}", not one of ${JOB_RESULTS.join(', ')}.`,
    );
  }
  return result;
}

/**
 * Reads a count a job gave as an output.
 *
 * @param env - The environment.
 * @param name - The variable.
 * @returns The count, or null when the job did not set it.
 * @throws {NoticeError} When it is set but not a whole number.
 */
export function optionalCount(env: Env, name: string): number | null {
  const value = env[name] ?? '';
  if (value === '') {
    return null;
  }
  if (!/^\d{1,9}$/u.test(value)) {
    throw new NoticeError('input', `${name} is not a whole number.`);
  }
  return Number(value);
}

export interface RunContext {
  readonly repo: string;
  readonly branch: string;
  readonly sha: string;
  readonly runUrl: URL;
  readonly commitUrl: URL;
  /** The repository's page, such as https://github.com/permitio/permit-node. */
  readonly repoUrl: string;
}

/**
 * The repository, branch, commit and run, from the variables the runner sets.
 *
 * @param env - The environment.
 * @returns The run context.
 * @throws {NoticeError} When a variable is missing or not in the form the runner gives.
 */
export function runContext(env: Env): RunContext {
  const server = required(env, 'GITHUB_SERVER_URL');
  if (parseHttps(server) === null) {
    throw new NoticeError('input', 'GITHUB_SERVER_URL is not an https URL.');
  }
  const repo = matching(env, 'GITHUB_REPOSITORY', /^[\w.-]+\/[\w.-]+$/u);
  const runId = matching(env, 'GITHUB_RUN_ID', /^\d+$/u);
  const sha = matching(env, 'GITHUB_SHA', /^[0-9a-f]{40}$/u);
  const branch = required(env, 'GITHUB_REF_NAME');
  const repoUrl = `${server.replace(/\/+$/u, '')}/${repo}`;
  return {
    repo,
    branch,
    sha,
    runUrl: new URL(`${repoUrl}/actions/runs/${runId}`),
    commitUrl: new URL(`${repoUrl}/commit/${sha}`),
    repoUrl,
  };
}

/**
 * The context line under a notice: its branch, its commit and its run.
 *
 * @param context - The run context.
 * @returns A context block.
 */
export function contextBlock(context: RunContext): Block {
  return {
    type: 'context',
    elements: [
      {
        type: 'mrkdwn',
        text: [
          `Branch ${codeSpan(context.branch)}`,
          `Commit ${slackLink(context.commitUrl, context.sha.slice(0, 7))}`,
          slackLink(context.runUrl, 'View the run'),
        ].join(' · '),
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// Posting

/**
 * Takes only `https://hooks.slack.com/services/...` with no user, password or port, so a
 * misconfigured secret cannot send a notice anywhere else.
 *
 * @param raw - The secret's value.
 * @returns The webhook, or null when it is not a Slack incoming webhook URL.
 */
export function parseWebhookUrl(raw: string): URL | null {
  const url = parseHttps(raw);
  const isSlackWebhook =
    url !== null &&
    url.host === SLACK_WEBHOOK_HOST &&
    url.pathname.startsWith(SLACK_WEBHOOK_PATH_PREFIX) &&
    url.username === '' &&
    url.password === '';
  return isSlackWebhook ? url : null;
}

export type Fetch = (url: URL, init: RequestInit) => Promise<Response>;

export interface PostOptions {
  readonly fetch: Fetch;
  readonly sleep: (ms: number) => Promise<void>;
  /** The secret that holds the webhook, which a refused post names. */
  readonly secret: string;
  readonly timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function slackErrorCode(response: Response): Promise<string | null> {
  try {
    const body = await response.text();
    const code = body.trim();
    return SLACK_ERROR_CODE.test(code) ? code : null;
  } catch {
    return null;
  }
}

/**
 * An error's name and code only: its message or cause can hold the URL.
 *
 * @param error - What was thrown.
 * @returns For example `TypeError (ECONNREFUSED)`.
 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return typeof error;
  }
  const own: unknown = Reflect.get(error, 'code');
  const { cause } = error;
  const causeCode = isRecord(cause) ? cause['code'] : undefined;
  const code = [own, causeCode].find((value) => typeof value === 'string');
  return typeof code === 'string' ? `${error.name} (${code})` : error.name;
}

/** A 429's Retry-After in seconds, as milliseconds up to the cap; null for any other form. */
function retryAfterMs(response: Response): number | null {
  const value = response.headers.get('retry-after')?.trim() ?? '';
  return /^\d+$/u.test(value) ? Math.min(Number(value) * 1000, SLACK_MAX_RETRY_AFTER_MS) : null;
}

/** One attempt: Slack's answer, or why there was none. */
async function attemptPost(
  webhook: URL,
  payload: SlackPayload,
  options: PostOptions,
  timeoutMs: number,
): Promise<Response | string> {
  try {
    return await options.fetch(webhook, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (error) {
    return error instanceof Error && error.name === 'TimeoutError'
      ? `Slack did not answer within ${timeoutMs / 1000} s`
      : `the request to Slack failed: ${describeError(error)}`;
  }
}

/**
 * Posts the payload. A 429, a 5xx, a network error and a timeout are tried again, up to three
 * attempts, waiting 2 s then 4 s, or as long as a 429's Retry-After asks (up to 30 s); any other
 * answer that is not 2xx fails at once. A redirect is an error, so the payload never leaves
 * hooks.slack.com. Slack may have taken a post it answered too late, so a timeout's retry can
 * post the notice twice.
 *
 * @param webhook - The webhook, as {@link parseWebhookUrl} returns it.
 * @param payload - The message.
 * @param options - The fetch and sleep to use, and the secret to name when Slack refuses.
 * @throws {NoticeError} When Slack did not take the notice; the message holds no URL.
 */
export async function postToSlack(
  webhook: URL,
  payload: SlackPayload,
  options: PostOptions,
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? SLACK_TIMEOUT_MS;
  let failure = '';
  let delayMs = SLACK_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= SLACK_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      await options.sleep(delayMs);
    }
    delayMs = SLACK_RETRY_DELAY_MS * attempt;
    const answer = await attemptPost(webhook, payload, options, timeoutMs);
    if (typeof answer === 'string') {
      failure = answer;
    } else if (answer.ok) {
      return;
    } else {
      const code = await slackErrorCode(answer);
      failure = `Slack answered ${answer.status}${code === null ? '' : ` (${code})`}`;
      if (answer.status === 429) {
        delayMs = retryAfterMs(answer) ?? delayMs;
      } else if (answer.status < 500) {
        throw new NoticeError('post', `${failure}. Check the ${options.secret} secret.`);
      }
    }
  }
  throw new NoticeError('post', `${failure}, after ${SLACK_ATTEMPTS} attempts.`);
}
