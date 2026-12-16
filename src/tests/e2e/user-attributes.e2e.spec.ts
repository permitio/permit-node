import { randomUUID } from 'node:crypto';

import type pino from 'pino';

import type { IPermitClient } from '#src/index';
import { cleanUp, createTestClient, describeApiErrors, expectNotFound } from '#src/tests/fixtures';
import { waitFor } from '#src/tests/helpers/wait-for';

let permit: IPermitClient;
let logger: pino.Logger;

// A key unique to this run, so an attribute left by an earlier run can't collide with it.
const ATTRIBUTE = `attributes_department_${process.pid}_${Date.now()}_${randomUUID().slice(0, 8)}`;

beforeAll(() => {
  ({ permit, logger } = createTestClient());
});

afterAll(async () => {
  // beforeAll never initialized the client (e.g. missing key)
  if (!permit) return;
  await cleanUp({
    [`user attribute ${ATTRIBUTE}`]: () => permit.api.userAttributes.delete(ATTRIBUTE),
  });
});

it('creates, gets, lists and deletes a user attribute', () =>
  describeApiErrors(logger, async () => {
    const { userAttributes } = permit.api;
    const definition = {
      key: ATTRIBUTE,
      type: 'string',
      description: 'Where the user works',
    } as const;

    const created = await userAttributes.create(definition);
    expect(created).toMatchObject(definition);
    expect(await userAttributes.get(ATTRIBUTE)).toEqual(created);
    expect(await userAttributes.get(created.id)).toEqual(created);
    const listed = await waitFor(
      () => userAttributes.list(),
      (attributes) => attributes.some(({ id }) => id === created.id),
      {
        message: `the created attribute ${ATTRIBUTE} is not listed`,
        describe: (attributes) => attributes.map(({ key }) => key).join(', '),
      },
    );
    expect(listed.find(({ id }) => id === created.id)).toEqual(created);

    await userAttributes.delete(ATTRIBUTE);
    await expectNotFound(() => userAttributes.get(ATTRIBUTE), `user attribute ${ATTRIBUTE}`);
  }));
