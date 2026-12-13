import { expect, test } from 'vitest';

import { formatSecurityDigest, STALE_PULL_REQUEST_DAYS } from '#scripts/format-security-digest.mjs';

const now = new Date('2026-12-14T09:00:00Z');
const daysAgo = (days) => new Date(now.getTime() - days * 86_400_000).toISOString();
const run = { url: 'https://example.test/run/1', createdAt: '2026-12-08T08:30:00Z' };
const failedScan =
  'Dependency security: FAIL\nevidence/a locked-runtime (Node v22.13.0): FAIL, 1 findings';

test('sends a digest with an empty queue and no scan history', () => {
  const { text } = formatSecurityDigest({ now, pulls: [], lastRun: null, summary: null });

  expect(text).toContain('*Weekly security digest* 2026-12-14');
  expect(text).toContain('Dependabot queue: 0 open, 0 stale (14+ days)');
  expect(text).toContain('Last dependency scan: none recorded');
});

test('flags only pull requests at or past the stale threshold', () => {
  const pulls = [
    { number: 1, title: 'Bump fresh', url: 'https://example.test/pr/1', createdAt: daysAgo(13) },
    {
      number: 2,
      title: 'Bump old',
      url: 'https://example.test/pr/2',
      createdAt: daysAgo(STALE_PULL_REQUEST_DAYS),
    },
  ];
  const { text } = formatSecurityDigest({ now, pulls, lastRun: run, summary: failedScan });

  expect(STALE_PULL_REQUEST_DAYS).toBe(14);
  expect(text).toContain('Dependabot queue: 2 open, 1 stale (14+ days)');
  expect(text).toContain('• <https://example.test/pr/2|#2> Bump old (14 days)');
  expect(text).not.toContain('#1');
});

test('escapes Slack control characters in pull request titles', () => {
  const pulls = [
    { number: 3, title: 'Bump <x> & y', url: 'https://example.test/pr/3', createdAt: daysAgo(20) },
  ];
  const { text } = formatSecurityDigest({ now, pulls, lastRun: null, summary: null });

  expect(text).toContain('Bump &lt;x&gt; &amp; y (20 days)');
});

test('reports the status of the last scan report, not the run conclusion, with its link', () => {
  const { text } = formatSecurityDigest({ now, pulls: [], lastRun: run, summary: failedScan });

  expect(text).toContain(
    'Last dependency scan: FAIL on 2026-12-08 <https://example.test/run/1|run>',
  );
});

test('says so when the last scan run saved no report', () => {
  const { text } = formatSecurityDigest({ now, pulls: [], lastRun: run, summary: null });

  expect(text).toContain(
    'Last dependency scan: no saved report on 2026-12-08 <https://example.test/run/1|run>',
  );
});

test('rejects a saved report that is not a dependency security summary', () => {
  expect(() =>
    formatSecurityDigest({ now, pulls: [], lastRun: run, summary: 'Something else' }),
  ).toThrow('Not a dependency security summary headline: Something else');
});

test('rejects a pull request timestamp that is not a date', () => {
  const pulls = [{ number: 4, title: 'Bad', url: 'https://example.test/pr/4', createdAt: 'soon' }];

  expect(() => formatSecurityDigest({ now, pulls, lastRun: null, summary: null })).toThrow(
    'invalid timestamp in digest input: soon',
  );
});
