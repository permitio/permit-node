import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, onTestFinished, test } from 'vitest';

import { appendGithubOutput, formatGithubOutput } from '#scripts/github-output.mjs';

const delimiter = 'ghadelimiter_fixed';

test('formats a multi-line value between its delimiter lines', () => {
  expect(formatGithubOutput({ name: 'api_key', value: 'line one\nline two', delimiter })).toBe(
    'api_key<<ghadelimiter_fixed\nline one\nline two\nghadelimiter_fixed\n',
  );
});

test('refuses a value that contains its delimiter', () => {
  expect(() =>
    formatGithubOutput({ name: 'env_id', value: `a\n${delimiter}\nb`, delimiter }),
  ).toThrow('contains its delimiter');
});

test.each(['', 'has space', '1leading-digit', 'name=value', 'new\nline'])(
  'refuses invalid output name %j',
  (name) => {
    expect(() => formatGithubOutput({ name, value: 'v', delimiter })).toThrow(
      'Invalid GitHub output name',
    );
  },
);

test('appends each output to the file with its own random delimiter', () => {
  const directory = mkdtempSync(join(tmpdir(), 'permit-github-output-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'output');
  appendGithubOutput({ file, name: 'env_id', value: 'id-1' });
  appendGithubOutput({ file, name: 'api_key', value: 'key-1' });
  const written = readFileSync(file, 'utf8');
  const envDelimiter = written.match(/^env_id<<(\S+)\nid-1\n\1\n/u)?.[1];
  const keyDelimiter = written.match(/\napi_key<<(\S+)\nkey-1\n\1\n$/u)?.[1];
  expect(envDelimiter).toMatch(/^ghadelimiter_[a-f0-9]{32}$/u);
  expect(keyDelimiter).toMatch(/^ghadelimiter_[a-f0-9]{32}$/u);
  expect(keyDelimiter).not.toBe(envDelimiter);
});

test('refuses to write without a GITHUB_OUTPUT file', () => {
  expect(() => appendGithubOutput({ file: undefined, name: 'env_id', value: 'x' })).toThrow(
    'GITHUB_OUTPUT is not set',
  );
});
