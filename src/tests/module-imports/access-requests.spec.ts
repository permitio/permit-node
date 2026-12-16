import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('both public entries expose the six access request methods and the enums', async () => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as esm from 'permitio';
const cjs = createRequire(import.meta.url)('permitio');
for (const sdk of [esm, cjs]) {
  const permit = new sdk.Permit({ token: 'fixture', log: { level: 'silent' } });
  const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(permit.api.accessRequests));
  assert.deepEqual(methods.sort(), [
    'approve', 'cancel', 'constructor', 'create', 'deny', 'get', 'list',
  ]);
  assert.deepEqual(sdk.RequestStatus, {
    Pending: 'pending', Approved: 'approved', Denied: 'denied', Canceled: 'canceled',
  });
  assert.deepEqual(sdk.RequestType, {
    AccessRequest: 'access_request', OperationApproval: 'operation_approval',
  });
}
console.log('ACCESS_REQUEST_EXPORTS_OK');
`,
    ],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  expect(stdout.trim()).toBe('ACCESS_REQUEST_EXPORTS_OK');
});

const consumer = `
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
declare const permit: sdk.Permit;
const api: sdk.IAccessRequestsApi = permit.api.accessRequests;
const scope: sdk.IAccessRequestScope = {
  elementsConfig: 'approvals', user: 'alice', tenant: 'acme',
};
const details: sdk.AccessRequestCreateDetails = { tenant: 'acme', role: 'auditor' };
const request: sdk.AccessRequestUserCreate = { access_request_details: details, reason: 'Audit' };
const review = { reviewer_comment: 'Welcome' };
const refusal: sdk.AccessRequestReviewDeny = { reviewer_comment: 'Ask your manager' };
const filters: sdk.IListAccessRequests = {
  status: sdk.RequestStatus.Pending, role: 'auditor', resource: 'document',
  resourceInstance: 'readme', page: 2, perPage: 3,
};
const listed = api.list(scope, filters);
const got = api.get(scope, 'id');
const created = api.create(scope, request);
const approved = api.approve(scope, 'id', review);
const approvedWithoutComment = api.approve(scope, 'id');
const denied = api.deny(scope, 'id', refusal);
const canceled = api.cancel(scope, 'id');
type Results = [
  Assert<Equal<Awaited<typeof listed>, sdk.PaginatedResultAccessRequestList>>,
  Assert<Equal<Awaited<typeof listed>['data'][number], sdk.AccessRequestList>>,
  Assert<Equal<Awaited<typeof got>, sdk.AccessRequestRead>>,
  Assert<Equal<Awaited<typeof created>, sdk.AccessRequestRead>>,
  Assert<Equal<Awaited<typeof approved>, sdk.AccessRequestApproved>>,
  Assert<Equal<Awaited<typeof denied>, sdk.AccessRequestDenied>>,
  Assert<Equal<Awaited<typeof canceled>, sdk.AccessRequestCanceled>>,
  Assert<Equal<typeof approvedWithoutComment, typeof approved>>,
  Assert<Equal<sdk.AccessRequestRead['access_request_details'], sdk.AccessRequestDetails>>,
  Assert<Equal<sdk.AccessRequestRead['type'], sdk.RequestType | undefined>>,
];
// @ts-expect-error The scope names the tenant too.
api.get({ elementsConfig: 'approvals', user: 'alice' }, 'id');
// @ts-expect-error The scope is one object, not three strings.
api.get('approvals', 'alice', 'acme', 'id');
// @ts-expect-error A request names the role it asks for.
api.create(scope, { access_request_details: { tenant: 'acme' } });
// @ts-expect-error An approval grants the role of the request.
api.approve(scope, 'id', { role: 'viewer' });
// @ts-expect-error A denial has no role.
api.deny(scope, 'id', { role: 'viewer' });
// @ts-expect-error Statuses are the published enum.
api.list(scope, { status: 'expired' });
// @ts-expect-error These calls do not go through the PDP, so there is nothing to wait for.
api.waitForSync(5);
declare const results: Results;
void results;
`;

test(
  'strict TS6 and TS7 consumers see the access request types',
  () => compileStrictConsumer('Access request', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
