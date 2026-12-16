import { randomUUID } from 'node:crypto';

import type pino from 'pino';

import { ApiErrorCode, type IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { rejectionOf } from '#src/tests/helpers/rejection';

let permit: IPermitClient;
let logger: pino.Logger;

const RUN_ID = `${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;
const EMAIL_USER = `paths+${RUN_ID}@example.com`;
const PROVIDER_USER = `auth0|paths_${RUN_ID}`;
// The API accepts no colon in the key of a new user, but looks up any key.
const ABSENT_USER = `auth0|paths:${RUN_ID}`;

beforeAll(() => {
  ({ permit, logger } = createTestClient());
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  await cleanUp({
    [`user ${EMAIL_USER}`]: () => permit.api.users.delete(EMAIL_USER),
    [`user ${PROVIDER_USER}`]: () => permit.api.users.delete(PROVIDER_USER),
  });
});

it.each([
  ['an email address', EMAIL_USER],
  ['a key with |', PROVIDER_USER],
])('gets, updates and deletes the user named by %s', (_name, key) =>
  describeApiErrors(logger, async () => {
    const { users } = permit.api;
    await users.create({ key });
    expect(await users.get(key)).toMatchObject({ key });
    expect(await users.update(key, { first_name: 'Ada' })).toMatchObject({
      key,
      first_name: 'Ada',
    });
    await users.delete(key);
    await expectNotFound(() => users.get(key), `user ${key}`);
  }),
);

it('asks the API for a key with | and :', async () => {
  const error = await rejectionOf(permit.api.users.get(ABSENT_USER));
  // A path without a route also answers 404, but has no error code.
  expect(error).toMatchObject({
    name: 'PermitApiError',
    status: 404,
    errorCode: ApiErrorCode.NotFound,
  });
});
