import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import { type AddressInfo } from 'node:net';

import { describe, expect, test } from 'vitest';

import {
  codeSpan,
  contextBlock,
  describeError,
  type Env,
  escapeMrkdwn,
  type Fetch,
  fitLines,
  jobResult,
  NoticeError,
  optionalCount,
  parseWebhookUrl,
  postToSlack,
  runContext,
  section,
  SLACK_MAX_RETRY_AFTER_MS,
  slackLink,
  type SlackPayload,
} from '#scripts/slack/post.ts';

const ZERO_WIDTH_SPACE = '\u200B';
const BACKTICK = '\u2019';
const ASTERISK = '\u2217';
const UNDERSCORE = '\uFF3F';
const TILDE = '\uFF5E';
const LINE_SEPARATOR = '\u2028';
const BIDI_OVERRIDE = '\u202E';

const SECRET_PATH = 'T0SECRET/B0SECRET/xoxWebhookSecretToken123';
const WEBHOOK = new URL(`https://hooks.slack.com/services/${SECRET_PATH}`);
const RUNNER: Env = {
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'permitio/permit-node',
  GITHUB_RUN_ID: '42',
  GITHUB_SHA: '3c987ef536da875237895040797b793b375a86ea',
  GITHUB_REF_NAME: 'main',
};
const PAYLOAD: SlackPayload = {
  text: 'hello',
  blocks: [section('hello')],
  unfurl_links: false,
  unfurl_media: false,
};

interface Recorded {
  readonly url: string;
  readonly init: RequestInit;
}

/** A fetch stand-in that answers from a list, in order, and records each request. */
function stubFetch(answers: readonly (Response | Error)[]): { fetch: Fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: Fetch = (url, init) => {
    calls.push({ url: url.href, init });
    const answer = answers[calls.length - 1];
    if (answer === undefined) {
      return Promise.reject(new Error('no more answers'));
    }
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  };
  return { fetch, calls };
}

/** A sleep stand-in that records each wait instead of waiting. */
function recordSleep(sleeps: number[]): (ms: number) => Promise<void> {
  return (ms) => {
    sleeps.push(ms);
    return Promise.resolve();
  };
}

function post(fetch: Fetch, sleeps: number[] = [], timeoutMs?: number): Promise<void> {
  const options = { fetch, sleep: recordSleep(sleeps), secret: 'SECURITY_SLACK_WEBHOOK_URL' };
  return postToSlack(
    WEBHOOK,
    PAYLOAD,
    timeoutMs === undefined ? options : { ...options, timeoutMs },
  );
}

function rateLimited(retryAfter?: string): Response {
  return new Response('rate_limited', {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'Retry-After': retryAfter },
  });
}

/** A fetch stand-in that never answers, until the request is aborted. */
const hang: Fetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => {
      reject(init.signal?.reason);
    });
  });

describe('escapeMrkdwn', () => {
  test('escapes &, < and > so text can neither link nor ping', () => {
    expect(escapeMrkdwn('<!channel> & <https://x|y>')).toBe(
      '&lt;!channel&gt; &amp; &lt;https://x|y&gt;',
    );
  });

  test('turns formatting characters into lookalikes', () => {
    expect(escapeMrkdwn('`a` *b* _c_ ~d~')).toBe(
      `${BACKTICK}a${BACKTICK} ${ASTERISK}b${ASTERISK} ${UNDERSCORE}c${UNDERSCORE} ` +
        `${TILDE}d${TILDE}`,
    );
  });

  test('keeps text on one line and drops invisible characters', () => {
    const text = `a\nb\r\n\tc${LINE_SEPARATOR}d${BIDI_OVERRIDE}e${ZERO_WIDTH_SPACE}f`;
    expect(escapeMrkdwn(text)).toBe('a b c def');
  });

  test('defuses @channel, @here and @everyone in any case', () => {
    expect(escapeMrkdwn('@channel @Here @everyone')).toBe(
      `@${ZERO_WIDTH_SPACE}channel @${ZERO_WIDTH_SPACE}Here @${ZERO_WIDTH_SPACE}everyone`,
    );
  });

  test('cuts long text before escaping, and leaves empty text empty', () => {
    expect(escapeMrkdwn('<'.repeat(5), 3)).toBe('&lt;&lt;&lt;…');
    expect(escapeMrkdwn('x'.repeat(101))).toBe(`${'x'.repeat(100)}…`);
    expect(escapeMrkdwn('')).toBe('');
  });
});

describe('codeSpan', () => {
  test('keeps _, * and ~, which Slack does not format in a code span', () => {
    expect(codeSpan('string_decoder *a* ~b~')).toBe('`string_decoder *a* ~b~`');
  });

  test('a backtick cannot close the span, and <, > and & neither ping nor link', () => {
    expect(codeSpan('a`<!channel>&b')).toBe(`\`a${BACKTICK}&lt;!channel&gt;&amp;b\``);
  });

  test('keeps text on one line, defuses @here, and cuts long text', () => {
    expect(codeSpan('a\nb @here')).toBe(`\`a b @${ZERO_WIDTH_SPACE}here\``);
    expect(codeSpan('abcdef', 3)).toBe('`abc…`');
  });
});

describe('slackLink', () => {
  test('a target cannot end the link: <, > and | are encoded, & is an entity', () => {
    const url = new URL('https://example.com/a?b=1&c=<x>|y');
    expect(slackLink(url, 'label')).toBe('<https://example.com/a?b=1&amp;c=%3Cx%3E%7Cy|label>');
  });

  test('only https is linked', () => {
    expect(() => slackLink(new URL('http://example.com/'), 'x')).toThrow(NoticeError);
    expect(() => slackLink(new URL('data:text/html,x'), 'x')).toThrow(
      'A link must be an https URL, not data:',
    );
  });
});

describe('fitLines', () => {
  test('keeps up to the line limit, then says how many were left out', () => {
    expect(fitLines(['a', 'b', 'c'], 2)).toBe('a\nb\n…and 1 more.');
    expect(fitLines(['a', 'b'], 2)).toBe('a\nb');
    expect(fitLines([], 2)).toBe('');
  });

  test("long lines: as many as fit in a section's 3000 characters", () => {
    const lines = Array.from({ length: 20 }, (_, index) => `${index}${'x'.repeat(400)}`);
    const text = fitLines(lines, 20);
    expect(text.length).toBeLessThanOrEqual(3000);
    expect(text.split('\n')).toHaveLength(8);
    expect(text.split('\n').at(-1)).toBe('…and 13 more.');
  });
});

describe('parseWebhookUrl', () => {
  test('takes https://hooks.slack.com/services/ URLs', () => {
    expect(parseWebhookUrl(WEBHOOK.href)?.href).toBe(WEBHOOK.href);
  });

  test.each([
    'http://hooks.slack.com/services/T/B/x',
    'https://hooks.slack.com.evil.example/services/T/B/x',
    'https://evil.example/hooks.slack.com/services/T/B/x',
    'https://evil.hooks.slack.com/services/T/B/x',
    'https://evilhooks.slack.com/services/T/B/x',
    'https://hooks.slack.com:8443/services/T/B/x',
    'https://user:pass@hooks.slack.com/services/T/B/x',
    'https://user@hooks.slack.com/services/T/B/x',
    'https://:pass@hooks.slack.com/services/T/B/x',
    'https://hooks.slack.com/workflows/T/B/x',
    'https://hooks.slack.com/services',
    'not a url',
    '',
  ])('refuses %s, which is not a Slack incoming webhook', (raw) => {
    expect(parseWebhookUrl(raw)).toBeNull();
  });
});

describe('postToSlack', () => {
  test('posts the payload as JSON, with no redirects and a timeout', async () => {
    const stub = stubFetch([new Response('ok')]);
    await post(stub.fetch);
    expect(stub.calls).toHaveLength(1);
    const [call] = stub.calls;
    expect(call?.url).toBe(WEBHOOK.href);
    expect(call?.init).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
    });
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(String(call?.init.body))).toStrictEqual(PAYLOAD);
  });

  test("a 4xx fails at once, with Slack's error code and the secret to check", async () => {
    const stub = stubFetch([new Response('no_service', { status: 404 })]);
    await expect(post(stub.fetch)).rejects.toMatchObject({
      name: 'NoticeError',
      reason: 'post',
      message: 'Slack answered 404 (no_service). Check the SECURITY_SLACK_WEBHOOK_URL secret.',
    });
    expect(stub.calls).toHaveLength(1);
  });

  test('a body that is not an error code is left out: it could echo the URL', async () => {
    const stub = stubFetch([new Response(`<html>${WEBHOOK.href}</html>`, { status: 403 })]);
    await expect(post(stub.fetch)).rejects.toThrow(
      /^Slack answered 403\. Check the SECURITY_SLACK_WEBHOOK_URL secret\.$/u,
    );
  });

  test('a 5xx is tried three times, waiting 2 s then 4 s, then fails', async () => {
    const sleeps: number[] = [];
    const stub = stubFetch([500, 502, 503].map((status) => new Response('', { status })));
    await expect(post(stub.fetch, sleeps)).rejects.toThrow('Slack answered 503, after 3 attempts.');
    expect(stub.calls).toHaveLength(3);
    expect(sleeps).toStrictEqual([2000, 4000]);
  });

  test('a 429 then a 200 posts', async () => {
    const stub = stubFetch([rateLimited(), new Response('ok')]);
    await post(stub.fetch);
    expect(stub.calls).toHaveLength(2);
  });

  test('a 5xx then a 200 posts', async () => {
    const stub = stubFetch([new Response('', { status: 503 }), new Response('ok')]);
    await post(stub.fetch);
    expect(stub.calls).toHaveLength(2);
  });

  test.each([
    ['5', [5000, 4000]],
    ['120', [SLACK_MAX_RETRY_AFTER_MS, 4000]],
    ['30', [30_000, 4000]],
    ['0', [0, 4000]],
    ['Wed, 21 Oct 2026 07:28:00 GMT', [2000, 4000]],
    ['-3', [2000, 4000]],
  ])('a 429 with Retry-After %s waits %j ms', async (retryAfter, expected) => {
    const sleeps: number[] = [];
    const stub = stubFetch([rateLimited(retryAfter), rateLimited(), rateLimited()]);
    await expect(post(stub.fetch, sleeps)).rejects.toThrow(
      'Slack answered 429 (rate_limited), after 3 attempts.',
    );
    expect(SLACK_MAX_RETRY_AFTER_MS).toBe(30_000);
    expect(sleeps).toStrictEqual(expected);
  });

  test('a timeout: Slack does not answer in time, three times', async () => {
    const sleeps: number[] = [];
    await expect(post(hang, sleeps, 20)).rejects.toThrow(
      'Slack did not answer within 0.02 s, after 3 attempts.',
    );
    expect(sleeps).toStrictEqual([2000, 4000]);
  });

  test('a network error names its code, never the URL', async () => {
    const refused = new TypeError(`fetch failed for ${WEBHOOK.href}`, {
      cause: Object.assign(new Error(`connect ECONNREFUSED ${WEBHOOK.href}`), {
        code: 'ECONNREFUSED',
      }),
    });
    const stub = stubFetch([refused, refused, refused]);
    const failure = await post(stub.fetch).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(NoticeError);
    expect(String(failure)).not.toContain(SECRET_PATH);
    expect(failure).toMatchObject({
      message: 'the request to Slack failed: TypeError (ECONNREFUSED), after 3 attempts.',
    });
  });
});

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString('utf8');
}

test('the real fetch follows no redirect: the payload stays on the webhook path', async () => {
  const received: string[] = [];
  const server = createServer((request, response) => {
    void readBody(request).then(() => {
      received.push(request.url ?? '');
      const { port } = server.address() as AddressInfo;
      response.writeHead(302, { Location: `http://127.0.0.1:${port}/elsewhere` }).end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const local: Fetch = (url, init) => fetch(`http://127.0.0.1:${port}${url.pathname}`, init);
    await expect(post(local)).rejects.toThrow(
      'the request to Slack failed: TypeError, after 3 attempts.',
    );
    expect(received).toStrictEqual(Array.from({ length: 3 }, () => `/services/${SECRET_PATH}`));
  } finally {
    server.close();
  }
});

describe('runContext', () => {
  test('the repository, branch, commit and run, with their links', () => {
    const context = runContext({ ...RUNNER, GITHUB_SERVER_URL: 'https://github.com/' });
    expect(context).toMatchObject({
      repo: 'permitio/permit-node',
      branch: 'main',
      sha: RUNNER['GITHUB_SHA'],
      repoUrl: 'https://github.com/permitio/permit-node',
    });
    expect(context.runUrl.href).toBe('https://github.com/permitio/permit-node/actions/runs/42');
    expect(context.commitUrl.href).toBe(
      `https://github.com/permitio/permit-node/commit/${RUNNER['GITHUB_SHA']}`,
    );
  });

  test.each([
    ['GITHUB_SERVER_URL', 'http://github.com', 'GITHUB_SERVER_URL is not an https URL.'],
    ['GITHUB_SERVER_URL', undefined, 'GITHUB_SERVER_URL is not set.'],
    ['GITHUB_REPOSITORY', 'permitio/permit node', 'GITHUB_REPOSITORY is not in the expected form.'],
    ['GITHUB_RUN_ID', '42a', 'GITHUB_RUN_ID is not in the expected form.'],
    ['GITHUB_SHA', 'main', 'GITHUB_SHA is not in the expected form.'],
    ['GITHUB_REF_NAME', '', 'GITHUB_REF_NAME is not set.'],
  ])('%s=%s is an input error', (name, value, message) => {
    const run = (): unknown => runContext({ ...RUNNER, [name]: value });
    expect(run).toThrow(message);
    expect(run).toThrow(expect.objectContaining({ reason: 'input' }) as Error);
  });

  test('the context line: an escaped branch, the commit and the run', () => {
    const context = runContext({ ...RUNNER, GITHUB_REF_NAME: '<!here>' });
    expect(contextBlock(context)).toStrictEqual({
      type: 'context',
      elements: [
        {
          type: 'mrkdwn',
          text:
            'Branch `&lt;!here&gt;` · ' +
            'Commit <https://github.com/permitio/permit-node/commit/' +
            `${RUNNER['GITHUB_SHA']}|3c987ef> · ` +
            '<https://github.com/permitio/permit-node/actions/runs/42|View the run>',
        },
      ],
    });
  });
});

describe('the environment readers', () => {
  test('jobResult takes the four results GitHub gives', () => {
    for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
      expect(jobResult({ RESULT: result }, 'RESULT')).toBe(result);
    }
    expect(() => jobResult({ RESULT: 'passed' }, 'RESULT')).toThrow(
      'RESULT is "passed", not one of success, failure, cancelled, skipped.',
    );
    expect(() => jobResult({}, 'RESULT')).toThrow('RESULT is not set.');
  });

  test('optionalCount: a whole number, or null when the job did not set it', () => {
    expect(optionalCount({ COUNT: '0' }, 'COUNT')).toBe(0);
    expect(optionalCount({ COUNT: '12' }, 'COUNT')).toBe(12);
    expect(optionalCount({ COUNT: '' }, 'COUNT')).toBeNull();
    expect(optionalCount({}, 'COUNT')).toBeNull();
    for (const value of ['-1', '1.5', '1; rm', ' 1', '9999999999']) {
      expect(() => optionalCount({ COUNT: value }, 'COUNT')).toThrow(
        'COUNT is not a whole number.',
      );
    }
  });
});

describe('describeError', () => {
  test("an error's name and code, never its message", () => {
    const own = Object.assign(new Error(`open ${SECRET_PATH}`), { code: 'EISDIR' });
    expect(describeError(own)).toBe('Error (EISDIR)');
    const caused = new TypeError(SECRET_PATH, { cause: { code: 'ECONNRESET' } });
    expect(describeError(caused)).toBe('TypeError (ECONNRESET)');
    expect(describeError(new RangeError(SECRET_PATH))).toBe('RangeError');
    expect(describeError(SECRET_PATH)).toBe('string');
  });
});
