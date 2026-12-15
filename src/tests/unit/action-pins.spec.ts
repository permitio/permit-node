import { expect, test } from 'vitest';

import { type ActionUse, actionUses, workflowActionUses } from '#src/tests/helpers/action-pins';

const pinned = /^(?<repository>[\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@(?<sha>[0-9a-f]{40})$/u;
const exactVersion = /^v\d+\.\d+\.\d+$/u;

// Lists the uses without a full commit SHA or a version comment, and the repositories with two pins.
function pinProblems(uses: readonly ActionUse[]): string[] {
  const problems: string[] = [];
  const pins = new Map<string, Set<string>>();
  for (const { file, uses: value, comment } of uses) {
    if (!exactVersion.test(comment)) problems.push(`${file}: ${value} has no version comment`);
    const { repository, sha } = pinned.exec(value)?.groups ?? {};
    if (repository === undefined) {
      problems.push(`${file}: ${value} is not pinned to a full commit SHA`);
    } else {
      pins.set(repository, (pins.get(repository) ?? new Set()).add(`${sha} # ${comment}`));
    }
  }
  for (const [repository, known] of pins) {
    if (known.size > 1) problems.push(`${repository} has ${known.size} pins`);
  }
  return problems;
}

test('every workflow pins an action to the same full commit SHA and names its version', () => {
  const uses = workflowActionUses();
  expect(uses.map(({ uses: value }) => value.split('@')[0])).toContain('actions/checkout');
  expect(pinProblems(uses)).toStrictEqual([]);
});

const sha = 'a'.repeat(40);
const otherSha = 'b'.repeat(40);

function workflowUsing(value: string): string {
  return `jobs:\n  job:\n    steps:\n      - uses: ${value}\n`;
}

const notPinned = 'second.yaml: owner/action@v1 is not pinned to a full commit SHA';

test.each([
  ['a tag', 'owner/action@v1 # v1.0.0', [notPinned]],
  [
    'a short SHA',
    'owner/action@aaaaaaa # v1.0.0',
    ['second.yaml: owner/action@aaaaaaa is not pinned to a full commit SHA'],
  ],
  [
    'no ref',
    'owner/action # v1.0.0',
    ['second.yaml: owner/action is not pinned to a full commit SHA'],
  ],
  [
    'no comment',
    `owner/action@${sha}`,
    [`second.yaml: owner/action@${sha} has no version comment`, 'owner/action has 2 pins'],
  ],
  [
    'a comment with the major version only',
    `owner/action@${sha} # v1`,
    [`second.yaml: owner/action@${sha} has no version comment`, 'owner/action has 2 pins'],
  ],
  ['another commit', `owner/action@${otherSha} # v1.0.0`, ['owner/action has 2 pins']],
  [
    'another commit at a sub-path',
    `owner/action/sub@${otherSha} # v1.0.0`,
    ['owner/action has 2 pins'],
  ],
  ['another version comment', `owner/action@${sha} # v1.0.1`, ['owner/action has 2 pins']],
  ['the same pin', `owner/action@${sha} # v1.0.0`, []],
  ['a file of this repository', './.github/workflows/other.yaml', []],
])('the pin check reads %s', (_label, value, problems) => {
  const uses = [
    ...actionUses('first.yaml', workflowUsing(`owner/action@${sha} # v1.0.0`)),
    ...actionUses('second.yaml', workflowUsing(value)),
  ];
  expect(pinProblems(uses)).toStrictEqual(problems);
});
