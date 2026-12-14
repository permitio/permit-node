import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, onTestFinished, test } from 'vitest';

import { type Io, main } from '#scripts/slack-notify.ts';
import { type Env, type Fetch, type SlackPayload } from '#scripts/slack/post.ts';

const FIXTURES = fileURLToPath(new URL('fixtures/slack/', import.meta.url));
const SECRET_PATH = 'T0SECRET/B0SECRET/xoxWebhookSecretToken123';
const WEBHOOK = `https://hooks.slack.com/services/${SECRET_PATH}`;
const RUNNER: Env = {
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'permitio/permit-node',
  GITHUB_RUN_ID: '42',
  GITHUB_SHA: '3c987ef536da875237895040797b793b375a86ea',
  GITHUB_REF_NAME: 'main',
};
const NOW = new Date('2026-12-14T09:00:00Z');

interface Run {
  readonly code: number;
  readonly log: string[];
  readonly posts: { url: string; payload: SlackPayload }[];
  readonly sleeps: number[];
}

/** Runs the CLI with `env`, a fetch that answers from `answers`, and a recorded log. */
async function run(env: Env, answers: readonly (Response | Error)[] = []): Promise<Run> {
  const log: string[] = [];
  const posts: { url: string; payload: SlackPayload }[] = [];
  const sleeps: number[] = [];
  const fetch: Fetch = (url, init) => {
    posts.push({ url: url.href, payload: JSON.parse(String(init.body)) as SlackPayload });
    const answer = answers[posts.length - 1] ?? new Response('ok');
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  const io: Io = {
    env: { ...RUNNER, ...env },
    fetch,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    now: () => NOW,
    log: (line) => {
      log.push(line);
    },
  };
  const code = await main(io);
  return { code, log, posts, sleeps };
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'slack-notify-'));
  onTestFinished(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/** The artifacts' layout: one folder per scanned Node version, each with both reports. */
async function auditDir(
  versions: readonly string[],
  transform?: (report: string) => string,
): Promise<string> {
  const dir = await tempDir();
  for (const version of versions) {
    for (const [kind, fixture] of [
      ['security-report', 'report.json'],
      ['security-preinstall', 'preinstall-report.json'],
    ] as const) {
      const target = join(dir, `dependency-security-${version}`, kind);
      await mkdir(target, { recursive: true });
      const content = await readFile(join(FIXTURES, fixture), 'utf8');
      await writeFile(join(target, 'report.json'), transform ? transform(content) : content);
    }
  }
  return dir;
}

/** The fixture reports with every finding removed. */
function clean(content: string): string {
  const report = JSON.parse(content) as { lanes: { scans: { findings: unknown[] }[] }[] };
  for (const lane of report.lanes) {
    for (const scan of lane.scans) {
      scan.findings = [];
    }
  }
  return JSON.stringify(report);
}

/** The fixture reports with every MODERATE finding made HIGH. */
function asHigh(content: string): string {
  return content.replaceAll('"severity": "moderate"', '"severity": "high"');
}

async function emptyQueue(): Promise<string> {
  const path = join(await tempDir(), 'dependabot.json');
  await writeFile(path, '[]');
  return path;
}

async function weeklyEnv(overrides: Env = {}): Promise<Env> {
  return {
    SLACK_NOTICE: 'weekly',
    SECURITY_SLACK_WEBHOOK_URL: WEBHOOK,
    SCANNED_NODE_VERSIONS: '22.13.0 24.0.0',
    AUDIT_DIR: await auditDir(['22.13.0', '24.0.0']),
    AUDIT_RESULT: 'success',
    GITLEAKS_RESULT: 'success',
    GITLEAKS_FINDINGS: '0',
    TRUFFLEHOG_RESULT: 'success',
    TRUFFLEHOG_VERIFIED: '0',
    DEPENDABOT_FILE: join(FIXTURES, 'dependabot.json'),
    ...overrides,
  };
}

const SECRETS_ENV: Env = {
  SLACK_NOTICE: 'verified-secrets',
  SECURITY_SLACK_WEBHOOK_URL: WEBHOOK,
  LOCATIONS_FILE: join(FIXTURES, 'trufflehog.jsonl'),
};

const RND_ENV: Env = {
  SLACK_NOTICE: 'rnd',
  SLACK_WEBHOOK_URL: WEBHOOK,
  SUBJECT: 'release 3.0.0',
  RESULT: 'success',
};

/** Nothing the CLI printed or posted holds the webhook's secret path or a secret's value. */
function expectNoLeak(result: Run): void {
  const everything = JSON.stringify([result.log, result.posts.map((post) => post.payload)]);
  expect(everything).not.toContain(SECRET_PATH);
  expect(everything).not.toContain('MARKER');
}

describe('SLACK_NOTICE', () => {
  test.each([undefined, '', 'daily', 'WEEKLY'])('%j is an input error: exit 2', async (notice) => {
    const result = await run({ SLACK_NOTICE: notice, SLACK_WEBHOOK_URL: WEBHOOK });
    expect(result.code).toBe(2);
    expect(result.log).toStrictEqual([
      '::error::SLACK_NOTICE is not one of weekly, verified-secrets, rnd.',
    ]);
    expect(result.posts).toStrictEqual([]);
  });
});

describe('weekly', () => {
  test('NOTICE: the real reports and the Dependabot queue post once, exit 0', async () => {
    const result = await run(await weeklyEnv());
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual([
      '::notice::Posted the weekly security notice (NOTICE) to Slack.',
    ]);
    expect(result.posts).toHaveLength(1);
    expect(result.posts[0]?.url).toBe(WEBHOOK);
    expect(result.posts[0]?.payload.text).toBe(
      ':large_orange_diamond: Weekly security scan of permitio/permit-node: advisories below ' +
        'HIGH in 3 packages, 3 open Dependabot pull requests (2 stale).',
    );
    expectNoLeak(result);
  });

  test('ALERT: a verified secret, posted with no broadcast mention', async () => {
    const env = await weeklyEnv({ TRUFFLEHOG_RESULT: 'failure', TRUFFLEHOG_VERIFIED: '1' });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual([
      '::notice::Posted the weekly security notice (ALERT) to Slack.',
    ]);
    const json = JSON.stringify(result.posts[0]?.payload);
    expect(result.posts[0]?.payload.text).toMatch(/^:rotating_light: Security alert: /u);
    expect(json).not.toMatch(/<!(?:here|channel|everyone)|(?<!\u200B)@(?:here|channel)\b/u);
  });

  test('ALERT: a HIGH advisory in a scanned report', async () => {
    const env = await weeklyEnv({ AUDIT_DIR: await auditDir(['22.13.0', '24.0.0'], asHigh) });
    const result = await run(env);
    expect(result.log).toStrictEqual([
      '::notice::Posted the weekly security notice (ALERT) to Slack.',
    ]);
  });

  test('NOTHING: no finding or open pull request, every scan complete: no post', async () => {
    const env = await weeklyEnv({
      AUDIT_DIR: await auditDir(['22.13.0', '24.0.0'], clean),
      DEPENDABOT_FILE: await emptyQueue(),
    });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual(['::notice::Nothing to report; no Slack message was posted.']);
    expect(result.posts).toStrictEqual([]);
  });

  test('NOTHING is decided before the webhook: none is needed to report nothing', async () => {
    const env = await weeklyEnv({
      AUDIT_DIR: await auditDir(['22.13.0'], clean),
      SCANNED_NODE_VERSIONS: '22.13.0',
      DEPENDABOT_FILE: await emptyQueue(),
      SECURITY_SLACK_WEBHOOK_URL: 'not a webhook',
    });
    const result = await run(env);
    expect(result.code).toBe(0);
  });

  test('missing scan reports and queue file are reported, not an error', async () => {
    const dir = await tempDir();
    const env = await weeklyEnv({
      AUDIT_DIR: dir,
      AUDIT_RESULT: 'failure',
      DEPENDABOT_FILE: join(dir, 'absent.json'),
    });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual([
      '::notice::Posted the weekly security notice (NOTICE) to Slack.',
    ]);
    expect(result.posts[0]?.payload.text).toBe(
      ':large_orange_diamond: Weekly security scan of permitio/permit-node: a Dependabot queue ' +
        'that was not counted, the dependency scan did not complete.',
    );
  });

  test('downloads that failed: no audit folder and no queue file, each reported', async () => {
    const runnerTemp = await tempDir();
    const env = await weeklyEnv({
      AUDIT_DIR: join(runnerTemp, 'audit'),
      DEPENDABOT_FILE: join(runnerTemp, 'dependabot', 'dependabot.json'),
    });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual([
      '::notice::Posted the weekly security notice (NOTICE) to Slack.',
    ]);
    const json = JSON.stringify(result.posts[0]?.payload);
    expect(json).toContain(':grey_question: Not counted: the pull request list is missing.');
    for (const node of ['22.13.0', '24.0.0']) {
      expect(json).toContain(
        `*Dependency scan, Node ${node}*\\n` +
          '`security-report` :warning: did not complete: report.json is missing.\\n' +
          '`security-preinstall` :warning: did not complete: report.json is missing.',
      );
    }
  });

  test("one Node version's artifact missing: the other version's reports still count", async () => {
    const runnerTemp = await tempDir();
    const audit = await auditDir(['22.13.0']);
    const env = await weeklyEnv({
      AUDIT_DIR: audit,
      DEPENDABOT_FILE: join(runnerTemp, 'dependabot', 'dependabot.json'),
    });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(result.posts[0]?.payload.text).toBe(
      ':large_orange_diamond: Weekly security scan of permitio/permit-node: advisories below ' +
        'HIGH in 3 packages, a Dependabot queue that was not counted, the dependency scan did ' +
        'not complete.',
    );
  });

  test('a malformed report is reported as not completed', async () => {
    const env = await weeklyEnv({
      SCANNED_NODE_VERSIONS: '22.13.0',
      AUDIT_DIR: await auditDir(['22.13.0'], () => '{"status":"PASS","lanes":[{"name":'),
      DEPENDABOT_FILE: await emptyQueue(),
    });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(JSON.stringify(result.posts[0]?.payload)).toContain(
      'did not complete: report.json is not JSON.',
    );
  });

  test.each<[string, Env, string]>([
    [
      'no SCANNED_NODE_VERSIONS',
      { SCANNED_NODE_VERSIONS: ' ' },
      'SCANNED_NODE_VERSIONS is not set.',
    ],
    [
      'a SCANNED_NODE_VERSIONS that is not versions',
      { SCANNED_NODE_VERSIONS: '22.13.0 ../etc' },
      'SCANNED_NODE_VERSIONS is not a space-separated list of versions.',
    ],
    [
      'an AUDIT_RESULT that is not a job result',
      { AUDIT_RESULT: '100% passed' },
      'AUDIT_RESULT is "100%25 passed", not one of success, failure, cancelled, skipped.',
    ],
    ['no AUDIT_DIR', { AUDIT_DIR: '' }, 'AUDIT_DIR is not set.'],
    ['no GITLEAKS_RESULT', { GITLEAKS_RESULT: undefined }, 'GITLEAKS_RESULT is not set.'],
    [
      'a GITLEAKS_FINDINGS that is not a count',
      { GITLEAKS_FINDINGS: 'two' },
      'GITLEAKS_FINDINGS is not a whole number.',
    ],
    ['no TRUFFLEHOG_RESULT', { TRUFFLEHOG_RESULT: '' }, 'TRUFFLEHOG_RESULT is not set.'],
    [
      'a TRUFFLEHOG_VERIFIED that is negative',
      { TRUFFLEHOG_VERIFIED: '-1' },
      'TRUFFLEHOG_VERIFIED is not a whole number.',
    ],
    ['no DEPENDABOT_FILE', { DEPENDABOT_FILE: undefined }, 'DEPENDABOT_FILE is not set.'],
    ['no GITHUB_RUN_ID', { GITHUB_RUN_ID: undefined }, 'GITHUB_RUN_ID is not set.'],
  ])('%s is an input error: exit 2, nothing posted', async (_name, overrides, message) => {
    const result = await run(await weeklyEnv(overrides));
    expect(result.code).toBe(2);
    expect(result.log).toStrictEqual([`::error::${message}`]);
    expect(result.posts).toStrictEqual([]);
  });

  test('empty counts are not input errors: the scan did not complete', async () => {
    const env = await weeklyEnv({ GITLEAKS_FINDINGS: '', TRUFFLEHOG_VERIFIED: undefined });
    const result = await run(env);
    expect(result.code).toBe(0);
    expect(result.posts[0]?.payload.text).toContain('TruffleHog and gitleaks did not complete');
  });
});

describe('verified-secrets', () => {
  test("posts where each secret is, never the secret's value", async () => {
    const result = await run(SECRETS_ENV);
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual(['::notice::Posted the verified-secrets notice to Slack.']);
    expect(result.posts[0]?.payload.text).toBe(
      ':rotating_light: Security alert: TruffleHog verified 2 secrets that still work in ' +
        'permitio/permit-node. Revoke each one where it was issued.',
    );
    expect(JSON.stringify(result.posts[0]?.payload)).toContain('src/tests/fixtures/config.ts');
    expectNoLeak(result);
  });

  test('no verified secret: nothing posted, exit 0', async () => {
    const path = join(await tempDir(), 'locations.jsonl');
    await writeFile(path, '');
    const result = await run({ ...SECRETS_ENV, LOCATIONS_FILE: path });
    expect(result).toMatchObject({
      code: 0,
      log: ['::notice::TruffleHog verified no secret, so no Slack message was posted.'],
      posts: [],
    });
  });

  test('a missing LOCATIONS_FILE is an input error: exit 2', async () => {
    const dir = await tempDir();
    const result = await run({ ...SECRETS_ENV, LOCATIONS_FILE: join(dir, 'absent.jsonl') });
    expect(result.code).toBe(2);
    expect(result.log).toStrictEqual(['::error::LOCATIONS_FILE names a file that does not exist.']);
  });

  test('a malformed line is an input error that never prints the line', async () => {
    const path = join(await tempDir(), 'locations.jsonl');
    await writeFile(path, '{"Verified":true,"Raw":"RAW-MARKER-CUT", "Redacted":');
    const result = await run({ ...SECRETS_ENV, LOCATIONS_FILE: path });
    expect(result.code).toBe(2);
    expect(result.log).toStrictEqual(['::error::LOCATIONS_FILE line 1 is not JSON.']);
    expectNoLeak(result);
  });

  test('no webhook: the secrets are not printed in its place', async () => {
    const result = await run({ ...SECRETS_ENV, SECURITY_SLACK_WEBHOOK_URL: undefined });
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual([
      '::notice::SECURITY_SLACK_WEBHOOK_URL is not set, so the verified-secrets notice was ' +
        'not posted.',
    ]);
    expectNoLeak(result);
  });

  test('a copy of the fixture with only unverified lines posts nothing', async () => {
    const path = join(await tempDir(), 'locations.jsonl');
    const content = await readFile(join(FIXTURES, 'trufflehog.jsonl'), 'utf8');
    const lines = content.split('\n').filter((line) => line.includes('"Verified":false'));
    await writeFile(path, lines.join('\n'));
    const result = await run({ ...SECRETS_ENV, LOCATIONS_FILE: path });
    expect(result.posts).toStrictEqual([]);
    expect(result.code).toBe(0);
  });
});

describe('rnd', () => {
  test('posts the one-line notice to SLACK_WEBHOOK_URL', async () => {
    const result = await run({ ...RND_ENV, SECURITY_SLACK_WEBHOOK_URL: 'https://example.com/' });
    expect(result.code).toBe(0);
    expect(result.log).toStrictEqual(['::notice::Posted the R&D notice to Slack.']);
    expect(result.posts[0]?.payload.text).toBe(
      ':white_check_mark: permit-node release 3.0.0: success. ' +
        '<https://github.com/permitio/permit-node/actions/runs/42|View the run>',
    );
  });

  test('a missing SUBJECT is an input error: exit 2', async () => {
    const result = await run({ ...RND_ENV, SUBJECT: undefined });
    expect(result).toMatchObject({ code: 2, log: ['::error::SUBJECT is not set.'], posts: [] });
  });
});

describe('the webhook', () => {
  test.each([undefined, '', '   '])(
    'unset (%j): a notice, exit 0, nothing posted',
    async (webhook) => {
      const result = await run({ ...RND_ENV, SLACK_WEBHOOK_URL: webhook });
      expect(result).toMatchObject({
        code: 0,
        log: ['::notice::SLACK_WEBHOOK_URL is not set, so the R&D notice was not posted.'],
        posts: [],
      });
    },
  );

  test.each([
    ['weekly', 'SECURITY_SLACK_WEBHOOK_URL', 'weekly security notice'],
    ['verified-secrets', 'SECURITY_SLACK_WEBHOOK_URL', 'verified-secrets notice'],
    ['rnd', 'SLACK_WEBHOOK_URL', 'R&D notice'],
  ])('%s with %s unset: one notice, exit 0', async (notice, secret, label) => {
    const env = { ...(await weeklyEnv()), ...SECRETS_ENV, ...RND_ENV, SLACK_NOTICE: notice };
    const result = await run({ ...env, [secret]: undefined });
    expect(result).toMatchObject({
      code: 0,
      log: [`::notice::${secret} is not set, so the ${label} was not posted.`],
      posts: [],
    });
  });

  test('surrounding whitespace is ignored', async () => {
    const result = await run({ ...RND_ENV, SLACK_WEBHOOK_URL: ` ${WEBHOOK}\n` });
    expect(result.posts.map((post) => post.url)).toStrictEqual([WEBHOOK]);
  });

  test.each([
    `http://hooks.slack.com/services/${SECRET_PATH}`,
    `https://hooks.slack.com.evil.example/services/${SECRET_PATH}`,
    `https://example.com/services/${SECRET_PATH}`,
  ])('not a Slack webhook: refused, never printed, exit 1', async (webhook) => {
    const result = await run({ ...RND_ENV, SLACK_WEBHOOK_URL: webhook });
    expect(result.code).toBe(1);
    expect(result.log).toStrictEqual([
      '::error::SLACK_WEBHOOK_URL is not a Slack incoming webhook URL ' +
        '(https://hooks.slack.com/services/...), so the R&D notice was not posted.',
    ]);
    expect(result.posts).toStrictEqual([]);
    expectNoLeak(result);
  });

  test('Slack refuses the post: its error code and the secret to check, exit 1', async () => {
    const result = await run(RND_ENV, [new Response('no_service', { status: 404 })]);
    expect(result.code).toBe(1);
    expect(result.log).toStrictEqual([
      '::error::The R&D notice was not posted: Slack answered 404 (no_service). ' +
        'Check the SLACK_WEBHOOK_URL secret.',
    ]);
    expect(result.posts).toHaveLength(1);
  });

  test('Slack fails three times: exit 1 after retries', async () => {
    const failures = [500, 502, 503].map((status) => new Response('', { status }));
    const result = await run(SECRETS_ENV, failures);
    expect(result.code).toBe(1);
    expect(result.posts).toHaveLength(3);
    expect(result.sleeps).toStrictEqual([2000, 4000]);
    expect(result.log).toStrictEqual([
      '::error::The verified-secrets notice was not posted: Slack answered 503, after 3 attempts.',
    ]);
    expectNoLeak(result);
  });

  test('a 429 then a 200: posted, exit 0', async () => {
    const limited = new Response('', { status: 429, headers: { 'Retry-After': '3' } });
    const result = await run(RND_ENV, [limited, new Response('ok')]);
    expect(result).toMatchObject({ code: 0, sleeps: [3000] });
    expect(result.posts).toHaveLength(2);
  });

  test('a network error that holds the URL: only its name and code are printed', async () => {
    const error = new TypeError(`fetch failed: ${WEBHOOK}`, {
      cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${WEBHOOK}`), { code: 'ENOTFOUND' }),
    });
    const result = await run(RND_ENV, [error, error, error]);
    expect(result.code).toBe(1);
    expect(result.log).toStrictEqual([
      '::error::The R&D notice was not posted: the request to Slack failed: ' +
        'TypeError (ENOTFOUND), after 3 attempts.',
    ]);
    expectNoLeak(result);
  });
});

test('an unexpected failure prints its name only, exit 1', async () => {
  const env = await weeklyEnv();
  const log: string[] = [];
  const code = await main({
    env: { ...RUNNER, ...env },
    fetch: () => Promise.resolve(new Response('ok')),
    sleep: () => Promise.resolve(),
    now: () => {
      throw new RangeError(`clock read ${WEBHOOK}`);
    },
    log: (line) => {
      log.push(line);
    },
  });
  expect(code).toBe(1);
  expect(log).toStrictEqual([
    '::error::The weekly security notice failed unexpectedly: RangeError.',
  ]);
});
