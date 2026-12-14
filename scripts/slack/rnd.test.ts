import { describe, expect, test } from 'vitest';

import { type Env, NoticeError, runContext } from '#scripts/slack/post.ts';
import {
  buildRndPayload,
  linkifyDetails,
  readRndNotice,
  type RndNotice,
} from '#scripts/slack/rnd.ts';

const ZERO_WIDTH_SPACE = '\u200B';
const ASTERISK = '\u2217';
const UNDERSCORE = '\uFF3F';

const CONTEXT = runContext({
  GITHUB_SERVER_URL: 'https://github.com',
  GITHUB_REPOSITORY: 'permitio/permit-node',
  GITHUB_RUN_ID: '42',
  GITHUB_SHA: '3c987ef536da875237895040797b793b375a86ea',
  GITHUB_REF_NAME: 'main',
});
const RUN_LINK = '<https://github.com/permitio/permit-node/actions/runs/42|View the run>';

function notice(overrides: Partial<RndNotice> = {}): RndNotice {
  return { subject: 'CI on main', result: 'success', details: '', detailsUrl: null, ...overrides };
}

function line(overrides: Partial<RndNotice> = {}): string {
  return buildRndPayload(CONTEXT, notice(overrides)).text;
}

describe('readRndNotice', () => {
  test('SUBJECT and RESULT, with DETAILS and DETAILS_URL when set', () => {
    const env: Env = {
      SUBJECT: 'release 3.0.0',
      RESULT: 'failure',
      DETAILS: 'npm publish failed',
      DETAILS_URL: 'https://www.npmjs.com/package/permitio',
    };
    const read = readRndNotice(env);
    expect(read).toMatchObject({
      subject: 'release 3.0.0',
      result: 'failure',
      details: 'npm publish failed',
    });
    expect(read.detailsUrl?.href).toBe('https://www.npmjs.com/package/permitio');
  });

  test('DETAILS and DETAILS_URL are optional', () => {
    expect(
      readRndNotice({ SUBJECT: 'CI on main', RESULT: 'success', DETAILS_URL: '' }),
    ).toStrictEqual(notice());
  });

  test.each<[string, Env, string]>([
    ['no SUBJECT', { RESULT: 'success' }, 'SUBJECT is not set.'],
    ['an empty SUBJECT', { SUBJECT: '', RESULT: 'success' }, 'SUBJECT is not set.'],
    ['no RESULT', { SUBJECT: 'x' }, 'RESULT is not set.'],
    [
      'an unknown RESULT',
      { SUBJECT: 'x', RESULT: 'ok' },
      'RESULT is "ok", not one of success, failure, cancelled, skipped.',
    ],
    [
      'an http DETAILS_URL',
      { SUBJECT: 'x', RESULT: 'success', DETAILS_URL: 'http://example.com' },
      'DETAILS_URL is not an https URL.',
    ],
    [
      'a DETAILS_URL that is not a URL',
      { SUBJECT: 'x', RESULT: 'success', DETAILS_URL: 'data:text/html,x' },
      'DETAILS_URL is not an https URL.',
    ],
  ])('%s is an input error', (_name, env, message) => {
    const read = (): unknown => readRndNotice(env);
    expect(read).toThrow(NoticeError);
    expect(read).toThrow(message);
  });
});

describe('the R&D line', () => {
  test.each([
    ['success', ':white_check_mark:'],
    ['failure', ':x:'],
    ['cancelled', ':white_circle:'],
    ['skipped', ':white_circle:'],
  ] as const)('%s: %s, the subject, the result and the run', (result, icon) => {
    expect(line({ result })).toBe(`${icon} permit-node CI on main: ${result}. ${RUN_LINK}`);
  });

  test('details sit between the result and the link, ending in one period', () => {
    expect(line({ subject: 'release 3.0.0', details: 'Published to npm.' })).toBe(
      `:white_check_mark: permit-node release 3.0.0: success. Published to npm. ${RUN_LINK}`,
    );
  });

  test.each([
    'npm dist-tag latest, https://www.npmjs.com/package/permitio/v/3.0.0',
    'npm dist-tag latest, https://www.npmjs.com/package/permitio/v/3.0.0.',
    'npm dist-tag latest, https://www.npmjs.com/package/permitio/v/3.0.0 ',
  ])(
    'details that end with a bare URL: the period after it stays out of the link (%j)',
    (details) => {
      const npm = 'https://www.npmjs.com/package/permitio/v/3.0.0';
      expect(line({ subject: 'release 3.0.0', details })).toBe(
        ':white_check_mark: permit-node release 3.0.0: success. npm dist-tag latest, ' +
          `<${npm}|${npm}>. ${RUN_LINK}`,
      );
    },
  );

  test.each([
    ['(see https://a.example/x)', '(see <https://a.example/x|https://a.example/x>).'],
    ['see https://a.example/x!', 'see <https://a.example/x|https://a.example/x>!.'],
    ['see https://a.example/x;', 'see <https://a.example/x|https://a.example/x>;.'],
    ['"https://a.example/x"', '"<https://a.example/x|https://a.example/x>".'],
  ])('trailing punctuation after a URL stays out of the link: %j', (details, expected) => {
    expect(line({ details })).toBe(
      `:white_check_mark: permit-node CI on main: success. ${expected} ${RUN_LINK}`,
    );
  });

  test("DETAILS_URL takes the run link's place", () => {
    const detailsUrl = new URL('https://github.com/permitio/permit-node/issues/9?a=1&b=2');
    expect(line({ result: 'failure', detailsUrl })).toBe(
      ':x: permit-node CI on main: failure. ' +
        '<https://github.com/permitio/permit-node/issues/9?a=1&amp;b=2|View details>',
    );
  });

  test('the payload: the line as its text and its one section, with no unfurling', () => {
    const payload = buildRndPayload(CONTEXT, notice());
    expect(payload).toStrictEqual({
      text: payload.text,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: payload.text } }],
      unfurl_links: false,
      unfurl_media: false,
    });
  });

  test('a subject cannot ping, link or format', () => {
    expect(line({ subject: '<!channel> @here *bold* <https://evil.example|x>' })).toBe(
      `:white_check_mark: permit-node &lt;!channel&gt; @${ZERO_WIDTH_SPACE}here ` +
        `${ASTERISK}bold${ASTERISK} &lt;https://evil.example|x&gt;: success. ${RUN_LINK}`,
    );
  });

  test('a long subject is cut at 100 characters', () => {
    expect(line({ subject: 'x'.repeat(150) })).toContain(`${'x'.repeat(100)}…: success.`);
  });
});

describe('linkifyDetails', () => {
  test('makes each bare https URL a link, leaving trailing punctuation out of it', () => {
    expect(linkifyDetails('See https://a.example/x_y, and (https://b.example/z).')).toBe(
      `See <https://a.example/x_y|https://a.example/x${UNDERSCORE}y>, and ` +
        '(<https://b.example/z|https://b.example/z>)',
    );
  });

  test('escapes the text around the links, and http stays text', () => {
    expect(linkifyDetails('<!here> & http://a.example *b* @channel')).toBe(
      `&lt;!here&gt; &amp; http://a.example ${ASTERISK}b${ASTERISK} @${ZERO_WIDTH_SPACE}channel`,
    );
  });

  test('a URL cannot smuggle a label or a second link', () => {
    expect(linkifyDetails('https://a.example/|<!channel>')).toBe(
      '<https://a.example/|https://a.example/>|&lt;!channel&gt;',
    );
    const result = linkifyDetails('https://a.example/?q=<x>');
    expect(result).toBe('<https://a.example/?q=|https://a.example/?q=>&lt;x&gt;');
  });

  test('keeps the text on one line and cuts it at 500 characters', () => {
    expect(linkifyDetails('a\nb\r\nc')).toBe('a b c');
    expect(linkifyDetails('y'.repeat(600))).toBe(`${'y'.repeat(500)}…`);
    expect(linkifyDetails('')).toBe('');
  });

  test('a URL that runs into the cut stays text: its end is lost', () => {
    const lead = 'x'.repeat(480);
    const url = `https://a.example/${'p'.repeat(40)}`;
    expect(linkifyDetails(`${lead} ${url}`)).toBe(`${lead} https://a.example/p…`);
    expect(linkifyDetails(`https://a.example/ok ${'y'.repeat(600)}`)).toBe(
      `<https://a.example/ok|https://a.example/ok> ${'y'.repeat(479)}…`,
    );
  });
});
