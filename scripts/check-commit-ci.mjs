import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const requiredCheckName = 'CI';
const githubActionsAppId = 15_368;
const pageSize = 100;
const maximumPages = 20;

/**
 * Requires every check run named `CI` on the commit to have completed with success. Check runs
 * are read through the checks API, so the release never calls the jobs that produce them. Only
 * runs created by the GitHub Actions app count. The name is the name of the ci.yaml aggregate job
 * `CI` (PER-20902); renaming that job makes this gate refuse every release.
 * @param options - Repository as `owner/name`, a full commit SHA, a read-scoped token and an
 *   optional fetch implementation for tests.
 * @throws When the commit has no `CI` check run, any is pending or unsuccessful, or the API fails.
 */
export async function requireCommitCi({ repository, sha, token, fetchImpl = fetch }) {
  assertReadable({ repository, sha, token });
  const runs = [];
  for (let page = 1; page <= maximumPages; page++) {
    const response = await fetchImpl(
      `https://api.github.com/repos/${repository}/commits/${sha}/check-runs` +
        `?per_page=${pageSize}&page=${page}`,
      {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'x-github-api-version': '2022-11-28',
        },
      },
    );
    if (!response.ok) {
      throw new Error(`Reading check runs for ${sha} failed with HTTP ${response.status}.`);
    }
    const body = await response.json();
    runs.push(...body.check_runs);
    if (body.check_runs.length < pageSize) break;
    if (page === maximumPages) {
      throw new Error(`Commit ${sha} has more check runs than the ${maximumPages}-page limit.`);
    }
  }
  const ci = runs.filter(
    (run) => run.name === requiredCheckName && run.app?.id === githubActionsAppId,
  );
  if (ci.length === 0) {
    throw new Error(`No "${requiredCheckName}" check run exists for ${sha}; it has not passed.`);
  }
  const unsuccessful = ci.filter(
    (run) => run.status !== 'completed' || run.conclusion !== 'success',
  );
  if (unsuccessful.length > 0) {
    throw new Error(
      `"${requiredCheckName}" for ${sha} has not succeeded: ${unsuccessful
        .map((run) => `${run.status}/${run.conclusion ?? 'none'}`)
        .join(', ')}.`,
    );
  }
}

/**
 * Requires `main` to still point at the commit, so a dispatch of an older main commit is refused.
 * @param options - Repository as `owner/name`, a full commit SHA, a read-scoped token and an
 *   optional fetch implementation for tests.
 * @throws When main points at another commit, the ref has no SHA, or the API fails.
 */
export async function requireMainHead({ repository, sha, token, fetchImpl = fetch }) {
  assertReadable({ repository, sha, token });
  const response = await fetchImpl(
    `https://api.github.com/repos/${repository}/git/ref/heads/main`,
    {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${token}`,
        'x-github-api-version': '2022-11-28',
      },
    },
  );
  if (!response.ok) {
    throw new Error(`Reading the main branch head failed with HTTP ${response.status}.`);
  }
  const body = await response.json();
  const head = body.object?.sha;
  if (typeof head !== 'string') {
    throw new TypeError(
      'The main branch ref has no commit SHA; it cannot be compared to the commit.',
    );
  }
  if (head !== sha) {
    throw new Error(`main is now at ${head}, not ${sha}; dispatch the current main head.`);
  }
}

function assertReadable({ repository, sha, token }) {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repository ?? '')) {
    throw new Error('Repository must be owner/name to read commit check runs.');
  }
  if (!/^[a-f0-9]{40}$/u.test(sha ?? '')) {
    throw new Error('Commit SHA must be a full 40-character SHA to read check runs.');
  }
  if (!token) throw new Error('A token with checks read access is required.');
}

const requireMainHeadFlag = '--require-main-head';

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const flags = process.argv.slice(2);
    const unknown = flags.filter((flag) => flag !== requireMainHeadFlag);
    if (unknown.length > 0) {
      throw new Error(
        `Unknown argument ${unknown.join(' ')}; the only accepted one is ${requireMainHeadFlag}.`,
      );
    }
    const options = {
      repository: process.env['GITHUB_REPOSITORY'],
      sha: process.env['GITHUB_SHA'],
      token: process.env['GITHUB_TOKEN'],
    };
    await requireCommitCi(options);
    if (flags.includes(requireMainHeadFlag)) {
      await requireMainHead(options);
      console.log(`"${requiredCheckName}" passed and the commit is the head of main.`);
    } else {
      console.log(`"${requiredCheckName}" passed for ${options.sha}.`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
