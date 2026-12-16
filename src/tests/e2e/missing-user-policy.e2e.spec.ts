import { randomUUID } from 'node:crypto';

import type pino from 'pino';

import { type IPermitClient, type MissingUserPolicy, PermitApiError } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// Keys unique to this run, so entities left by another spec or an earlier run can't change the
// results.
const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const unique = (key: string) => `missing_${key}_${RUN_ID}`;

const ROLE = unique('role');
const EXISTING_USER = unique('existing');
const FAIL_USER = unique('fail');
const IGNORE_USER = unique('ignore');
const CREATE_USER = unique('create');

interface Answer {
  accepted: boolean;
  /** Only of a refused request, and undefined when no answer arrived. */
  status?: number | undefined;
  body: unknown;
}

let answers: Record<MissingUserPolicy, Answer>;

/** Assigns the role to the users and returns what the API answered, also when it refused. */
async function bulkAssign(missingUserPolicy: MissingUserPolicy, users: string[]): Promise<Answer> {
  const assignments = users.map((user) => ({ user, role: ROLE, tenant: 'default' }));
  try {
    const body = await permit.api.roleAssignments.bulkAssign(assignments, { missingUserPolicy });
    return { accepted: true, body };
  } catch (error) {
    if (!(error instanceof PermitApiError)) throw error;
    const { status, response, message } = error;
    return { accepted: false, status, body: response?.data ?? message };
  }
}

// The three requests run here and not in the tests: a failing test stops the whole run, while a
// failing hook fails this file alone. The error names the answer for each policy.
beforeAll(async () => {
  ({ permit, logger } = createTestClient());
  await describeApiErrors(logger, async () => {
    await permit.api.roles.create({ key: ROLE, name: 'Role' });
    await permit.api.users.create({ key: EXISTING_USER });
  });
  const fail = await bulkAssign('fail', [EXISTING_USER, FAIL_USER]);
  const ignore = await bulkAssign('ignore', [EXISTING_USER, IGNORE_USER]);
  const create = await bulkAssign('create', [CREATE_USER]);
  answers = { fail, ignore, create };
  if (fail.status !== 404 || !ignore.accepted || !create.accepted) {
    throw new Error(
      'roleAssignments.bulkAssign() does not support missingUserPolicy: expected a 404 for ' +
        `"fail" and a report for "ignore" and "create", got ${JSON.stringify(answers)}`,
    );
  }
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  const { api } = permit;
  const steps: Record<string, () => Promise<unknown>> = {};
  for (const key of [EXISTING_USER, FAIL_USER, IGNORE_USER, CREATE_USER]) {
    steps[`user ${key}`] = () => api.users.delete(key);
  }
  steps[`role ${ROLE}`] = () => api.roles.delete(ROLE);
  await cleanUp(steps);
});

it('"fail" creates nothing, not even the assignment of the existing user', () =>
  describeApiErrors(logger, async () => {
    // The request with "ignore" names the existing user again: it could not create that assignment
    // if the refused request had.
    expect(answers.ignore.body).toEqual({ assignments_created: 1 });
    await expectNotFound(() => permit.api.users.get(FAIL_USER), `user ${FAIL_USER}`);
  }));

it('"ignore" skips the missing user', () =>
  describeApiErrors(logger, async () => {
    const assignments = await waitFor(
      () => permit.api.roleAssignments.list({ role: ROLE, user: [EXISTING_USER, IGNORE_USER] }),
      (list) => list.length > 0,
      { timeoutMs: 60_000, message: 'the assignment of the existing user is not listed' },
    );
    expect(assignments.map(({ user }) => user)).toEqual([EXISTING_USER]);
    await expectNotFound(() => permit.api.users.get(IGNORE_USER), `user ${IGNORE_USER}`);
  }));

it('"create" creates the missing user and the assignment', () =>
  describeApiErrors(logger, async () => {
    expect(answers.create.body).toEqual({ assignments_created: 1 });
    const assignments = await waitFor(
      () => permit.api.roleAssignments.list({ role: ROLE, user: CREATE_USER }),
      (list) => list.length > 0,
      { timeoutMs: 60_000, message: 'the assignment of the created user is not listed' },
    );
    expect(assignments).toHaveLength(1);
    expect(await permit.api.users.get(CREATE_USER)).toMatchObject({ key: CREATE_USER });
  }));
