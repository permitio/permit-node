import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  compileStrictConsumer,
  STRICT_CONSUMER_TIMEOUT,
} from '#src/tests/module-imports/strict-consumer';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('both public entries expose the calls made with an Elements token', async () => {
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
  for (const group of [permit.elements.accessRequests, permit.elements.operationApprovals]) {
    assert.deepEqual(Object.getOwnPropertyNames(Object.getPrototypeOf(group)).sort(), [
      'approve', 'cancel', 'constructor', 'create', 'deny', 'get', 'list', 'updateReviewer',
    ]);
  }
  assert.equal('ElementsAccessRequestsApi' in sdk, false);
  assert.equal('ElementsOperationApprovalsApi' in sdk, false);
}
console.log('ELEMENTS_REQUEST_EXPORTS_OK');
`,
    ],
    { cwd: root, encoding: 'utf8', timeout: 30_000 },
  );
  expect(stdout.trim()).toBe('ELEMENTS_REQUEST_EXPORTS_OK');
});

const consumer = `
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
declare const permit: sdk.Permit;
const elements: sdk.IPermitElementsApi = permit.elements;
const requests: sdk.IElementsAccessRequestsApi = elements.accessRequests;
const approvals: sdk.IElementsOperationApprovalsApi = elements.operationApprovals;
async function scopeOf(): Promise<sdk.IElementsScope> {
  const login = await elements.loginAs({ userId: 'alice', tenantId: 'acme' });
  if (!login.element_bearer_token) throw new Error(login.error ?? 'No login');
  return { elementsConfig: 'approvals', elementsToken: login.element_bearer_token };
}
declare const scope: Awaited<ReturnType<typeof scopeOf>>;
const request: sdk.AccessRequestUserCreate = {
  access_request_details: { tenant: 'acme', role: 'auditor' }, reason: 'Audit',
};
const details: sdk.OperationApprovalCreateDetails = {
  tenant: 'acme', resource: 'document', resource_instance: 'readme',
};
const approval: sdk.OperationApprovalUserCreate = {
  access_request_details: details, reason: 'Publish',
};
const review: sdk.AccessRequestReview = { role: 'viewer', reviewer_comment: 'Viewer is enough' };
const comment: sdk.OperationApprovalReview = { reviewer_comment: 'Go ahead' };
const requestFilters: sdk.IListElementsAccessRequests = {
  status: sdk.RequestStatus.Pending, tenant: 'acme', role: 'auditor', resource: 'document',
  resourceInstance: 'readme', page: 2, perPage: 3,
};
const approvalFilters: sdk.IListOperationApprovals = {
  status: 'pending', resource: 'document', resourceInstance: 'readme', page: 2, perPage: 3,
};
const requestCalls = [
  requests.list(scope), requests.list(scope, requestFilters), requests.get(scope, 'id'),
  requests.create(scope, request), requests.updateReviewer(scope, 'id', review),
  requests.approve(scope, 'id'), requests.approve(scope, 'id', comment),
  requests.deny(scope, 'id'), requests.deny(scope, 'id', comment), requests.cancel(scope, 'id'),
] as const;
const approvalCalls = [
  approvals.list(scope), approvals.list(scope, approvalFilters), approvals.get(scope, 'id'),
  approvals.create(scope, approval), approvals.updateReviewer(scope, 'id', comment),
  approvals.approve(scope, 'id'), approvals.approve(scope, 'id', comment),
  approvals.deny(scope, 'id'), approvals.deny(scope, 'id', comment), approvals.cancel(scope, 'id'),
] as const;
type Requests = typeof requestCalls;
type Approvals = typeof approvalCalls;
type Results = [
  Assert<Equal<Awaited<Requests[0]>, sdk.PaginatedResultAccessRequestList>>,
  Assert<Equal<Awaited<Requests[2]>, sdk.AccessRequestRead>>,
  Assert<Equal<Awaited<Requests[3]>, sdk.AccessRequestRead>>,
  Assert<Equal<Awaited<Requests[4]>, sdk.AccessRequestRead>>,
  Assert<Equal<Awaited<Requests[5]>, sdk.AccessRequestApproved>>,
  Assert<Equal<Awaited<Requests[7]>, sdk.AccessRequestDenied>>,
  Assert<Equal<Awaited<Requests[9]>, sdk.AccessRequestCanceled>>,
  Assert<Equal<Awaited<Approvals[0]>, sdk.PaginatedResultOperationApprovalList>>,
  Assert<Equal<Awaited<Approvals[0]>['data'][number], sdk.OperationApprovalList>>,
  Assert<Equal<Awaited<Approvals[2]>, sdk.OperationApprovalRead>>,
  Assert<Equal<Awaited<Approvals[3]>, sdk.OperationApprovalRead>>,
  Assert<Equal<Awaited<Approvals[4]>, sdk.OperationApprovalRead>>,
  Assert<Equal<Awaited<Approvals[5]>, sdk.OperationApprovalApproved>>,
  Assert<Equal<Awaited<Approvals[7]>, sdk.OperationApprovalDenied>>,
  Assert<Equal<Awaited<Approvals[9]>, sdk.OperationApprovalCanceled>>,
  Assert<Equal<sdk.OperationApprovalRead['access_request_details'], sdk.OperationApprovalDetails>>,
];
// @ts-expect-error The user's token is required.
requests.get({ elementsConfig: 'approvals' }, 'id');
// @ts-expect-error A refused login has no token, so check it first.
requests.get({ elementsConfig: 'approvals', elementsToken: undefined }, 'id');
// @ts-expect-error The login says who the user is; the scope does not name one.
requests.get({ ...scope, user: 'alice', tenant: 'acme' } satisfies sdk.IElementsScope, 'id');
// @ts-expect-error An approval grants the role of the request.
requests.approve(scope, 'id', { role: 'viewer' });
// @ts-expect-error A change of the review needs the change.
requests.updateReviewer(scope, 'id');
// @ts-expect-error An operation approval names its resource.
approvals.create(scope, { access_request_details: { tenant: 'acme' } });
// @ts-expect-error An operation approval has no role to change.
approvals.updateReviewer(scope, 'id', { role: 'viewer' });
// @ts-expect-error The tenant of an operation approval list is the one of the login.
approvals.list(scope, { tenant: 'acme' });
// @ts-expect-error These calls do not go through the PDP, so there is nothing to wait for.
requests.waitForSync(5);
declare const results: Results;
void results;
`;

test(
  'strict TS6 and TS7 consumers see the types of the calls made with an Elements token',
  () => compileStrictConsumer('Elements request', consumer),
  STRICT_CONSUMER_TIMEOUT,
);
