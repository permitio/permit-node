import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';

const namePattern = /^[A-Za-z_][A-Za-z0-9_-]*$/u;

/**
 * Formats one step output in GitHub's multi-line `name<<DELIMITER` form.
 * @param options - Output name, value, and the delimiter line that closes the value.
 * @returns The text to append to the GITHUB_OUTPUT file.
 * @throws When the name is not a plain identifier or the value contains the delimiter.
 */
export function formatGithubOutput({ name, value, delimiter }) {
  if (!namePattern.test(name)) throw new Error('Invalid GitHub output name.');
  if (value.includes(delimiter)) throw new Error('GitHub output value contains its delimiter.');
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

/**
 * Appends one step output to the GITHUB_OUTPUT file with a fresh random delimiter.
 * @param options - Path to the GITHUB_OUTPUT file, output name, and string value.
 * @throws When the output file path is missing or the name or value is rejected.
 */
export function appendGithubOutput({ file, name, value }) {
  if (!file) throw new Error('GITHUB_OUTPUT is not set; cannot record a step output.');
  const delimiter = `ghadelimiter_${randomBytes(16).toString('hex')}`;
  appendFileSync(file, formatGithubOutput({ name, value, delimiter }));
}
