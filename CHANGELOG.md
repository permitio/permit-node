# Changelog

Versions before 3.0.0 are described on the
[GitHub releases page](https://github.com/permitio/permit-node/releases).

## 3.2.0

This release adds organizations, organization members and a resource filter. Code written for 3.1.0
needs no change, except a typed test double of `IPermitApi`.

### Added

#### Management APIs

- `permit.api.organizations.list()`, `get()` and `create()`. When an API key creates an
  organization, the result has the secret of a new API key.
  ([README](README.md#organizations-and-members))
- `permit.api.members.list()` reads the members of an organization with their grants, and
  `getAuthenticated()` reads the member whose access token the client uses.
  ([README](README.md#organizations-and-members))
- `typeAttributes` on `permit.api.resources.list()` lists the resources whose `type_attributes` have
  the values you give. ([README](README.md#list-filters))
- The types of a member's fields are exported: `IdentityRead`, `InviteRead`, `InviteStatus` and
  `OnboardingStep`.

### Changed

- A typed test double of `IPermitApi` needs the new properties `organizations` and `members`.
  ([T3](MIGRATION.md#t3--strict-consumer-types))

### Fixed

- An error's `retry-after`, `content-length` and `content-type` response headers are shown also when
  the request has the same short value. After a list call with `perPage: 100`, a `retry-after` of
  `100` read `[REDACTED]`. ([README](README.md#logging-and-errors))
- A value in a request's query, such as `search`, is removed from errors and logs also when the
  answer repeats it as the query spells it: with `+` for a space, or with a percent escape for a
  quote or a parenthesis. ([README](README.md#logging-and-errors))

## 3.1.0

This release adds nested groups, bulk calls, access requests and two request options. Most code
written for 3.0.0 needs no change. Read Changed below for the types and calls that differ.

### Added

#### Management APIs

- `permit.api.groups.assignGroup()` and `removeGroup()` put the members of one group in another.
  ([README](README.md#groups))
- `permit.api.tenants.bulkCreate()` and `bulkDelete()`, and
  `permit.api.resourceInstances.bulkReplace()` and `bulkDelete()`.
  ([README](README.md#bulk-tenants-and-resource-instances))
- `permit.api.pdps.refreshPdp()` asks one PDP to reload its data.
  ([README](README.md#tenant-membership-detailed-lists-and-pdp-refresh))
- `missingUserPolicy` on `roleAssignments.bulkAssign()` says what happens to a user that does not
  exist. ([README](README.md#users-that-do-not-exist-in-a-bulk-role-assignment))
- `permit.api.accessRequests` files and reviews access requests with the API key. Early access: it
  can change in a minor release. ([README](README.md#access-requests-early-access))
- `permit.elements.accessRequests` and `permit.elements.operationApprovals` do the same as a user
  who is logged in to Permit Elements. Early access: they can change in a minor release.
  ([README](README.md#access-requests-and-operation-approvals-as-an-elements-login-early-access))
- New list filters: several users, roles or tenants and a resource type on role assignments,
  `search` on resource instances, roles, resources and condition sets, `includeBuiltIn` on
  resources, and `includeResourceInstanceRoles` on tenant users. The types of role assignment
  filters with lists are `IFilterRoleAssignments` and `IFilterRoleAssignmentsDetailed`.
  ([README](README.md#list-filters))

#### Requests

- `apiTimeout`, or `PERMIT_API_TIMEOUT`, limits each Permit API call, retries included, in
  milliseconds. There is no limit by default, as before. ([README](README.md#timeouts))
- `pdpAxiosInstance` sends PDP requests through your own Axios instance, for a proxy, a private CA,
  an agent or interceptors. ([README](README.md#timeouts))

#### Errors and types

- `PermitApiError` has the details that the API sends: `errorCode`, `errorId`, `title`,
  `supportLink`, `additionalInfo` and `validationErrors`.
  ([README](README.md#logging-and-errors))
- Condition sets have the API's new field `render_issue`.

### Changed

- A typed test double of `IPermitApi`, `IPermitElementsApi`, `IGroupsApi`, `IPdpsApi`,
  `ITenantsApi` or `IResourceInstancesApi` needs the new members.
  ([T3](MIGRATION.md#t3--strict-consumer-types))
- The `user`, `role` and `tenant` that `roleAssignments.list()` and `listDetailed()` take can be
  lists. If a test double reads them as single values, type its `params` as `IListRoleAssignments`
  or `IListRoleAssignmentsDetailed`, which still have single values.
- A subclass of `PermitApiError` that already has a property named like one of the new details,
  such as `title`, needs `override` on it when `noImplicitOverride` is on.
- An empty key, and a key with a character that a URL path cannot hold as it is, throws
  `RequiredError` before a request is sent. The access request and operation approval methods throw
  a `TypeError` instead. Pass keys as they are, not percent-encoded.
  ([A3](MIGRATION.md#a3--returned-values-and-runtime-corrections))
- `resource` and other role assignment filters that 3.0.0 ignored in JavaScript now apply.
- The SDK logs a warning when `apiUrl` has a user name or password, because the API then answers
  401, and when `proxyFactsViaPdp` is on with the cloud PDP, which does not serve it.
- A call that the cloud PDP does not serve says in its error that it needs a container PDP.

### Fixed

- A PDP query no longer fails with `ECONNRESET` or `EPIPE` because the server had closed the idle
  connection. The SDK sends it again at once, within its timeout.
- A successful answer of the Permit API that is not JSON, or is empty where a value is expected,
  throws `PermitApiError`. Check test mocks that answer with plain text or an empty body.
- With `throwOnError: false`, a failed PDP call is logged once, not twice. Its second line,
  `Permit authorization failed`, is gone, so update alerts that match it.

## 3.0.0

This major release adds Groups, object filtering and five management APIs. It checks every PDP
answer before your code uses it, and it removes the old flat API methods.

**Upgrading from 2.x?** Read [Breaking changes](#breaking-changes), then follow the
[migration guide](MIGRATION.md). The code at the end of an entry, such as A1, links to its section
in the guide. The migration scanner reports the same codes.

### Requirements

- Node.js 22.13.0 or later. ([C1](MIGRATION.md#c1--supported-node-and-typescript-versions))
- TypeScript 5.3 or later, if your project uses TypeScript. Earlier versions cannot read the 3.0
  types, and `skipLibCheck` does not help.
- Update `permitio` in `package.json` and in your lockfile.
  ([P1](MIGRATION.md#p1--dependency-and-lock))

### Breaking changes

#### API methods

- The 29 flat methods, such as `permit.api.createUser()`, are gone. Use the grouped methods, such as
  `permit.api.users.create()`. ([A1](MIGRATION.md#a1--flat-methods-are-removed))
- `api.getMethods()`, `ApiContext.level` and five old exports are gone.
  ([A2](MIGRATION.md#a2--method-bag-five-legacy-exports-and-context-alias))
- `users.list()`, `tenants.list()`, `tenants.listTenantUsers()`, `resourceInstances.list()` and
  `relationshipTuples.list()` return up to 100 records by default. The API's own default was 30.
  Pass `perPage` to choose another size.
  ([A3](MIGRATION.md#a3--returned-values-and-runtime-corrections))
- `resourceRelations.list()` returns the array of relations, as its type always said. 2.x returned
  the whole page. ([A3](MIGRATION.md#a3--returned-values-and-runtime-corrections))
- Unassigning a role and deleting a relationship tuple, a condition set rule or a role derivation
  return nothing, as their types always said. 2.x returned the response body.
  ([A3](MIGRATION.md#a3--returned-values-and-runtime-corrections))
- A key of `.` or `..` is rejected before the request is sent. In 2.x such a key changed the URL, so
  the call could reach another route.
  ([A3](MIGRATION.md#a3--returned-values-and-runtime-corrections))
- Imports of the package's internal files need a review, because the layout changed. `import` and
  `require` of `permitio` both still work. ([C2](MIGRATION.md#c2--imports-and-modules))

#### Permission checks

- Only a real `true` allows access. A PDP or OPA answer that is malformed or incomplete throws
  `PermitPDPStatusError`, or counts as denied with `throwOnError: false`. 2.x passed on values such
  as `1` or `'false'`. ([W1](MIGRATION.md#w1--literal-and-whole-result-validation))
- Request interceptors on `opaAxiosInstance` receive the body as JSON text, not as an object.
  ([W2](MIGRATION.md#w2--opa-request-hooks-now-receive-json-text))
- `checkAllTenants()` sends its input as a JSON body and checks every tenant in the answer. Update
  mocks that match the old request. ([W3](MIGRATION.md#w3--all-tenants-requests))
- `bulkCheck()` uses the context of each single check, which overrides the context of the whole
  call. 2.x ignored it. ([W6](MIGRATION.md#w6--context-and-snapshots))
- `useOpa: true` works only with `check()`. 2.x ignored it in the other queries; 3.0 reports an
  error. ([W1](MIGRATION.md#w1--literal-and-whole-result-validation))
- With `throwOnError: false`, a failed `bulkCheck()` returns one `false` for each check instead of
  an empty array, and a failed `checkAllTenants()` returns an empty array instead of throwing.
  ([E1](MIGRATION.md#e1--pdp-errors-and-non-throwing-results))
- `bulkCheck()` needs a complete check in every array position. An empty or incomplete one throws
  `PermitError`, or denies the whole list with `throwOnError: false`.
  ([E1](MIGRATION.md#e1--pdp-errors-and-non-throwing-results))

#### Configuration and logging

- `new Permit()` checks its options and throws `TypeError` for a bad token, URL, timeout or retry
  setting. A URL with a trailing line break, as when it is read from a file, is now refused.
  ([F1](MIGRATION.md#f1--effective-constructor-validation-and-logging-defaults))
- `log.json: false` prints readable text. In 2.x it still printed JSON. JSON stays the default.
  ([F1](MIGRATION.md#f1--effective-constructor-validation-and-logging-defaults))
- A supplied `axiosInstance` or `opaAxiosInstance` must come from axios 1.0.0 or later.
  ([F1](MIGRATION.md#f1--effective-constructor-validation-and-logging-defaults))
- `permit.config` is read-only. Create a new client to change the token or another setting.
  ([F2](MIGRATION.md#f2--configuration-and-api-context-ownership))
- The SDK no longer adds its retries, logging or settings to your Axios instance.
  ([W5](MIGRATION.md#w5--injected-axios-ownership))

#### Errors

- `PermitPDPStatusError` now extends `PermitConnectionError`, so check for `PermitPDPStatusError`
  first. ([E1](MIGRATION.md#e1--pdp-errors-and-non-throwing-results))
- `PermitApiError.originalError` is a cleaned copy of the Axios error, without the request. Read
  `status`, `code` and `message`. ([E2](MIGRATION.md#e2--rest-and-scope-error-snapshots))

#### Retries and timeouts

Retries are still off by default. ([W4](MIGRATION.md#w4--retries-and-shared-timeout-budget))

- `POST` and `PATCH` calls to the Permit API are never retried, even if you list them in
  `retryMethods`.
- All attempts of a call share one timeout. In 2.x each attempt had the full timeout.
- A custom `retryCondition` receives a small plain object instead of the Axios error, which holds
  the API key. It must return `true` or `false`; a Promise or any other value fails the request.
- Without a response, the SDK retries only for a fixed list of network error codes. A host name
  that does not resolve now fails on the first attempt.
- A `Retry-After` longer than `maxDelay` stops the retries. 2.x retried earlier than the server
  allowed.
- Timeouts are whole milliseconds from 0 to 2147483647. Axios turned a fraction such as `0.5` into
  `0`, which can mean no timeout at all.

#### Types

- Many result fields are now typed as possibly `null`, because the API returns `null` there. If
  `tsc` reports one, compare with `== null`. ([T3](MIGRATION.md#t3--strict-consumer-types))
- Classes and test doubles that implement the SDK's interfaces must add the new members.
  ([T3](MIGRATION.md#t3--strict-consumer-types))
- `EnvironmentCopyConflictStrategyEnum` is now `EnvironmentCopyConflictStrategy`, `Statistics` is
  now `EnvironmentStatistics`, and some types require a `tenant`.
  ([T1](MIGRATION.md#t1--removed-symbols-and-generated-models))
- Five bulk user and relationship tuple methods return an unspecified `object`. Their old result
  types were wrong. ([T2](MIGRATION.md#t2--unspecified-bulk-results))

### Added

#### Permission queries

- `permit.filterObjects()` checks a list in one request and returns the objects the user can access.
  ([N3](MIGRATION.md#n3--permission-context-discovery-and-filtering))
- `permit.getAuthorizedUsers()` lists who can do an action on a resource.
  ([N3](MIGRATION.md#n3--permission-context-discovery-and-filtering))
- `permit.getUserTenants()` lists the tenants where a user has a role. Needs a container PDP.
  ([N3](MIGRATION.md#n3--permission-context-discovery-and-filtering))
- `permit.checkUrl()` checks access to a URL. Needs a container PDP.
- `permit.getLocalRoleAssignments()` lists the role assignments a PDP holds. Needs a container PDP.
- `permit.getUserPermissions()` accepts request context.
  ([N3](MIGRATION.md#n3--permission-context-discovery-and-filtering))

#### Management APIs

- `permit.api.groups`: put users in groups and give a group a role. ([N1](MIGRATION.md#n1--groups))
- `permit.api.apiKeys`: list, create, rotate and delete API keys.
- `permit.api.auditLogs`: read an environment's authorization audit logs.
- `permit.api.userInvites`: create, update, approve and delete user invites.
- `permit.api.userAttributes`: manage the user attribute schema.
- `permit.api.proxyConfigs`: manage proxy configurations.
- `permit.api.roles.bulkCreateOrReplace()`: write many roles in one call.
- `permit.api.environments.copyAsync()` and `getCopyResult()`: copy an environment in the
  background.
- `permit.api.tenants.addUser()`: create a user inside a tenant.
  ([N2](MIGRATION.md#n2--membership-detailed-reads-and-refresh))
- `permit.api.pdps.refresh()`: ask an environment's PDPs to reload their data.
  ([N2](MIGRATION.md#n2--membership-detailed-reads-and-refresh))
- `listDetailed()` on role assignments, resource instances and relationship tuples.
  ([N2](MIGRATION.md#n2--membership-detailed-reads-and-refresh))
- `users.list()` accepts `searchOperator` and `includeResourceInstanceRoles`, and `tenants.list()`
  accepts `includeTotalCount`.
- `conditionSets.list()` can filter by `type`, and `conditionSetRules.list()` no longer needs all
  three of its filters. ([A4](MIGRATION.md#a4--condition-filters))

#### Requests and types

- Each permission check or query that the SDK sends to the PDP has an `X-Request-ID`, which stays
  the same when the SDK retries. An ID set in your Axios defaults is kept.
- Your own attribute types work on users, tenants and resource instances, as in
  `permit.api.users.get<MyAttributes>('alice')`. ([T3](MIGRATION.md#t3--strict-consumer-types))
- A user read from the API can be passed straight to `permit.check()`.
  ([T3](MIGRATION.md#t3--strict-consumer-types))
- Many more types are exported from `permitio`, such as `IResourceRolesApi`, `ILoggerConfig` and
  `ApiErrorCode`.
- The types include the API's new fields, such as `issuer`, `audience` and `user_key_claim` on
  `JwksConfig`, and its new `ApiErrorCode` values.

### Fixed

- The `X-Permit-SDK-Version` header holds the SDK's version. 2.x sent your application's version.
  ([F1](MIGRATION.md#f1--effective-constructor-validation-and-logging-defaults))
- A PDP URL with a path, such as `http://gateway/pdp`, gives a correct OPA URL. 2.x left out a
  slash. ([W2](MIGRATION.md#w2--opa-request-hooks-now-receive-json-text))

### Security

- Error messages and SDK logs leave out the API key and other credentials. They also leave out
  short request values that stand as a whole word, so match an error's `status` or `code`, not its
  text. ([E2](MIGRATION.md#e2--rest-and-scope-error-snapshots))
- Control characters in an error's text, such as terminal escape sequences, become spaces.
- `console.log()` and `JSON.stringify()` of `permit.config` hide the token. A copy such as
  `{ ...permit.config }` still holds it.
  ([F2](MIGRATION.md#f2--configuration-and-api-context-ownership))

### Dependencies

- Three runtime dependencies are left, each pinned to an exact version: axios 1.22.0, pino 10.4.0
  and pino-pretty 13.2.0. axios 1.22.0 no longer allows follow-redirects 1.16.0 and 1.16.1,
  which have known vulnerabilities. ([P1](MIGRATION.md#p1--dependency-and-lock))
- `@bitauth/libauth`, `axios-retry`, `lodash`, `path-to-regexp`, `require-in-the-middle` and
  `url-parse` are gone. If your code imports one of them, add it to your own `package.json`.
  ([C3](MIGRATION.md#c3--direct-use-of-former-transitive-dependencies))
- pino moves from 8 to 10. The JSON log lines are the same. If you pass your own pino logger to an
  API class such as `UsersApi`, TypeScript needs pino 9.8.0 or later.
  ([P1](MIGRATION.md#p1--dependency-and-lock))
