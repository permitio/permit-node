# Changelog

## 3.0.0

See [the migration guide](MIGRATION.md) for affected callers, actions and retained behavior.

- **P1**: Upgrade the direct dependency and application lock.
- **C1**: Support Node `>=22.13.0`.
- **C1**: TypeScript projects need TypeScript 5.3 or later. Earlier versions cannot read the 3.0
  types, and `skipLibCheck` does not help.
- **C2**: Preserve named CommonJS/ESM imports and loader-specific declarations;
  review internal paths.
- **C3**: Remove six former dependencies (`@bitauth/libauth`, `axios-retry`, `lodash`,
  `path-to-regexp`, `require-in-the-middle`, `url-parse`); consumers that import them must
  declare them.
- The three runtime dependencies are exact pins: axios 1.22.0, pino 10.4.0 and pino-pretty 13.2.0.
  axios 1.22.0 requires follow-redirects 1.16.2 or later, so an application lock can no longer
  resolve the 1.16.0 and 1.16.1 releases that GHSA-mrwp-f3q8-3g9p affects. Later axios patch and
  minor releases come through the weekly Dependabot `runtime-dependencies` group and reach
  applications in a new `permitio` release.
- pino moves from 8 to 10. The SDK's JSON log lines are the same with both. The exported API
  classes, such as `UsersApi`, take a pino `Logger`, so TypeScript code that passes its own logger
  to one needs pino 9.8.0 or later. A logger from an older pino still works at run time. If
  TypeScript 5 reports TS1259 in `pino.d.ts`, as it does by default for CommonJS output, set
  `esModuleInterop` or `skipLibCheck` to `true`.
- pino-pretty moves from 10 to 13.
- **A1**: Remove all 29 flat API methods in favor of grouped clients. The 14 user and tenant
  replacements follow `proxyFactsViaPdp` and the facts sync timeout settings; the flat methods
  always used `apiUrl`. The `listTenants(page)` replacement passes `perPage: 30` to keep the 2.x
  pages. The `listRoles()` and `getAssignedRoles(user, tenant)` replacements return up to 100 rows
  on page 1, where the flat methods sent no pagination and got the API's default of 30.
- **A2**: Remove getMethods, five legacy exports, and ApiContext.level.
- **A3**: Adapt page/sync/rule results; reject empty rule creation. Unassigning a role and deleting
  a relationship tuple, a condition-set rule or a role derivation return nothing.
- **A4**: Allow omitted/partial condition filters; permission filters use the action key/ID.
- **F1**: Validate effective constructor options and default unset logging format to JSON.
  `pdp` and `apiUrl` must start with `http://` or `https://` (any case) and contain no backslash,
  whitespace, control character, literal query (`?`) or fragment (`#`). `http:/host`,
  `http:\\host` and `https:host`, which Axios refuses to send, throw `TypeError` at construction.
  So does a URL with a tab, space, CR or LF, such as a `PERMIT_PDP_URL` read from a file that
  ends in a newline, which 2.x dropped; trim the value before construction.
  Breaking: `log.json: false` now selects pretty text rather than the old JSON output.
  Update log parsers or use `log.json: true`. Pretty output writes synchronously; blocked stdout
  can delay the application. The default JSON destination is unchanged. A supplied
  `axiosInstance` or `opaAxiosInstance` must come from axios 1.0.0 or later. TypeScript accepts
  one from any of those versions, and `permit.config` gives it back with axios 1.22.0 types.
  `waitForSync()` throws `TypeError` for a timeout that `factsSyncTimeout` refuses: `NaN`,
  negative or infinite.
- **F2**: Freeze SDK settings and copy initial context while keeping caller transports live.
- **E1**: Normalize PDP errors and preserve denial cardinality in non-throwing bulk results.
- **E2**: Detach and bound REST/scope error data; remove raw request and error identity access.
- **W1**: Require literal booleans and validate complete authorization responses. In 2.x a missing
  or falsy `allow`, as in an OPA `{ result: {} }`, was `false`, and a truthy non-boolean `allow`
  was returned as-is, by check and in each bulk entry. Both now raise `PermitPDPStatusError` in
  throwing mode, or return the denial fallback otherwise.
- **W2**: Serialize enforcement bodies before Axios; OPA hooks now receive JSON text.
- **W3**: Send normalized all-tenants JSON and validate allowed_tenants grants.
- **W4**: Exclude REST POST/PATCH retries and share each request's timeout budget across
  attempts, for REST, Elements, PDP and OPA. The default retry condition retries a response-less
  error only for `ERR_NETWORK`, `ECONNRESET`, `ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`,
  `EAI_AGAIN`, `EPIPE`, `ENETUNREACH` and `EHOSTUNREACH`; 2.7.6 and 2.7.7 retried every
  response-less error, such as `ENOTFOUND`.
- **W5**: Preserve live injected Axios behavior across entries without changing caller defaults.
- **W6**: Apply per-check context precedence and snapshot caller inputs without mutation.
- **T1**: Rename/remove generated symbols and require actual tenant fields.
- **T2**: Type five bulk results as unspecified object; verify persisted outcomes by reads.
- **T3**: Separate constructor/config types and accurately infer list envelopes, including
  `roles.list()`, `resources.list()` and `users.getAssignedRoles()` with a runtime flag. Classes
  and typed test doubles implementing these interfaces must add the new members: `IPermitClient`,
  `IPermitApi`, `ITenantsApi` (`addUser`), `IRolesApi` (`bulkCreateOrReplace`),
  `IEnvironmentsApi` (`copyAsync`, `getCopyResult`), and `IRoleAssignmentsApi`,
  `IResourceInstancesApi` and `IRelationshipTuplesApi` (`listDetailed`).
- **T3**: Result types say which fields can be `null`, such as a role's `description`, a role
  assignment's `resource_instance`, a relationship tuple's `subject_details` and a user's `email`.
  The API returns `null` there when a field has no value; the 2.x types did not say so. If `tsc`
  reports one of these fields, compare with `== null` instead of `=== undefined`. The migration
  guide lists the fields. Request types also accept `null` where the API does.
- **T3**: A user read from the API can be passed to `permit.check()` and the other checks. `IUser`
  accepts a `null` `email` or `attributes`, and the SDK leaves it out of the request.
- Add the API's new fields and values to the types: `issuer`, `audience` and `user_key_claim` on
  `JwksConfig`, `jwks_unpinned` on environments, `delete_target_only_condition_sets` on
  `EnvironmentCopy`, and the `CONDITION_SET_OVER_DEPTH`, `POLICY_GUARD_PROTECTED`, `KEY_SCOPE`,
  `NOT_PROVISIONED` and `POLICY_BUILD_NOT_RECORDED` values of `ApiErrorCode`.
- **N1**: Add eight GA grouped Groups operations.
- **N2**: Add new-user tenant membership, three detailed lists, and environment refresh ack.
- **N3**: Add permission context, authorized-user/role-tenant discovery, and object filtering.
- Add `permit.api.userInvites` create/list/get/update/delete/approve for facts invites. `approve()`
  reports every HTTP 400 with a fixed message and omits the server's text.
- Add `permit.api.auditLogs` list/get for the selected environment's authorization audit logs.
  `DetailedAuditLogModel.raw_data` is typed `AuditLogRawData`, the union of the engine log types.
- Add `permit.api.environments.copyAsync` and `getCopyResult` for background environment copies;
  the SDK returns each task response once and does not poll.
- `users.list()` accepts `searchOperator` and `includeResourceInstanceRoles`.
  `tenants.list({ includeTotalCount: true })` returns the complete page with `total_count`.
- Add `permit.getLocalRoleAssignments` with dedicated local query/row types, complete array
  validation and one-page REST pagination. Invalid input, OPA, malformed pages and unavailable
  HTTP 404/405/501 remain visible even in non-throwing mode.
- Add typed `permit.api.apiKeys` list/get/create/delete/rotate/getScope operations through
  the control plane, preserving complete pages, scoped bodies and optional returned secrets.
  Management does not initialize context; rotation is bodyless and is not replayed by the SDK.
- Add typed `permit.api.proxyConfigs` for the five published control-plane configuration routes,
  preserving complete mapping rules and received secret values without input rehydration.
- Add `permit.checkUrl` and `CheckUrlConfig` for the published container URL check, with
  tenant/context/timeout options. Invalid input, unsupported OPA, malformed decisions and
  unavailable HTTP 404/405/501 remain visible even in non-throwing mode.
- Add typed `permit.api.roles.bulkCreateOrReplace` for existing tenant and resource role bulk
  creation/replacement, preserving the complete `created` and `updated` result arrays.
- Add `permit.api.userAttributes` for user attribute schema list/get/create/update/delete,
  preserving the dedicated routes and complete `ResourceAttributeRead` results. User values
  remain managed through `permit.api.users`.
- Export the `IResourceRelationsApi` and `IResourceRolesApi` interfaces and their public contracts,
  plus missing method input/result types. `ApiContextLevel` and `PermitContextChangeError` are also
  named root exports. Generate linked group reference pages and validate local reference targets.
- Export the types that exported types reference, so each has a reference page: `ILoggerConfig`,
  `IMultiTenancyConfig`, `TenantPermissions`, `ResourcePermissions`, the pagination and
  role-assignment list helpers, and 25 generated models, including the `AuditLogEngine`,
  `ApiErrorCode`, `SearchOperator` and `UserStatus` values. Documentation generation now fails when
  an exported type references one that is neither exported nor listed as an exception in
  `typedoc.json`.
- `new Permit()` works without an options object, reading every setting from the environment, and
  a nested `log` or `multiTenancy` field left `undefined` keeps its default, as in 2.x. The
  `IPermitOptions` type accepts that `undefined` under `exactOptionalPropertyTypes`.
- **F1**: `X-Permit-SDK-Version` carries the SDK's own version; it carried the host application's
  `npm_package_version`.
- PDP requests send an `X-Request-ID` header by default: one ID per logical call, kept through SDK
  retries. A usable ID inherited from the Axios defaults is kept; an unusable or blank one is
  replaced by a generated UUID. Other inherited headers and caller defaults are unchanged. OPA and
  control-plane requests keep their existing headers. No configuration is needed.
- **W2**: A PDP URL with a path prefix (`http://gateway/pdp`) gives the OPA URL
  `http://gateway:8181/pdp/v1/data/permit/`; 2.x joined the prefix without a slash.
- **W4**: Breaking: a custom `retryCondition` receives an `IRetryConditionError` instead of the
  Axios error, whose `config.headers` hold the API key. It has `code`, `response.status`,
  `response.headers['retry-after']` and `config.method`, under the same names as before, and
  nothing else. Update a function that reads another field, calls `axios.isAxiosError()` or types
  its parameter as `AxiosError`. The function must return `true` or `false`: any other result, such
  as `undefined` or a Promise, fails the request. 2.7.6 and 2.7.7 passed the Axios error, accepted
  any result and awaited a Promise.
- **W4**: A PDP retry stops when less than a millisecond of the timeout budget is left, instead of
  sending its last attempt with no timeout.
- **W4**: A `Retry-After` longer than `maxDelay` stops retrying and throws the response's error (a
  `429` or `503`, for example); 2.7.6 and 2.7.7 retried after `maxDelay`, before the server allowed
  it. A shorter `Retry-After` on any retried response is waited exactly. Raise `maxDelay` to wait
  longer.
- **E2**: Error and log messages remove a credential (Basic or proxy auth, including a supplied
  Axios instance's defaults, URL user information, a supplied Axios instance's default query
  parameters, or a request or HTTP client default header other than the protocol and SDK headers) at
  any length, inside longer words too. Other request values shorter than 8 characters are removed
  only where they stand as a whole word: `admin` is removed from `role admin`, and `administrator`
  stays. They stay in a connection failure's own description and in the configured PDP and API
  addresses.
- **E2**: Each control character in an error's text, such as a line break or a terminal escape
  sequence in a PDP reply, becomes a space in the thrown error and in the logs.
- A partly redacted error body keeps its surrounding text when a later error layer sanitizes it
  again. A large request, such as a `bulkCheck()` of many items, keeps the transport `code`,
  including TLS and certificate-verification codes, names it once in the PDP connection message
  and keeps the configured PDP address instead of a generic message.
- **F1**, **W4**: Timeouts must be whole milliseconds from 0 to 2147483647. Axios truncated a
  fraction such as `0.5` to `0`, which disabled the timeout on Node's native transport and timed the
  request out at once through follow-redirects. A fractional SDK `timeout` throws `TypeError` at
  construction. A supplied `axiosInstance` or `opaAxiosInstance` with a fractional default `timeout`
  fails each request that uses that default before it is sent: REST and Elements methods reject with
  `PermitApiError` (or `PermitContextError` from the API key scope lookup), and `check()` with
  `useOpa: true` rejects with `PermitConnectionError`, or returns `false` with
  `throwOnError: false`. An SDK or per-call `timeout` replaces the `opaAxiosInstance` default.
- **E1**: A per-call `timeout` that is not whole milliseconds from 0 to 2147483647 rejects with
  `PermitError` before any request, regardless of `throwOnError`. In 2.x a numeric string such as
  `'500'` ran with that timeout and `NaN` used the configured one; a negative value threw an
  uncaught `RangeError` from the socket, and an infinite value or one above 2147483647 failed as a
  PDP connection error, or a deny with `throwOnError: false`.
- **E1**: `bulkCheck()` requires a check object with a string `action` and a string or object `user`
  and `resource` at every array position. Any other slot, such as a hole, `null`, a primitive or
  `{}`, raises `PermitError` in throwing mode, and denies every position otherwise, before any
  request. The message is `permit.bulkCheck() requires a check object at every array position`. In
  2.x a hole was skipped, a `null` slot threw a raw `TypeError`, and a primitive or incomplete slot
  reached the PDP as a check without its user, action or resource. A `checks` value that is not an
  array raises `PermitError` in either mode; in 2.x `null` threw a raw `TypeError`, or returned
  `[]` with `throwOnError: false`.
- **E1**: `checkAllTenants()` follows the SDK `throwOnError` setting: with `false` it logs a failure
  and returns `[]`. It has no per-call options. In 2.x it always rejected.
- **F2**: `util.inspect()` and `JSON.stringify()` show the configured token, and the generated
  clients' access token, as `[REDACTED]`; `permit.config.token` still reads it. Only these two
  redact: a spread copy of `permit.config`, `Object.entries()`, `console.table()`,
  `structuredClone()` of a copy without the Axios instances, and passing the configuration to pino
  as a merge object or child bindings expose the key. A token of `[REDACTED]`, as a JSON copy of
  `permit.config` carries, throws `TypeError` at construction instead of being sent as
  `Bearer [REDACTED]`.
- **A3**: `resourceRelations.list` returns the relation array from a pagination envelope or from
  the raw-array response of older APIs. Any other success body, such as `{}` or `null`, rejects
  with `PermitApiError` instead of returning `undefined`.
- `users.list`, `tenants.list`, `tenants.listTenantUsers`, `resourceInstances.list` and
  `relationshipTuples.list` default to `page: 1, perPage: 100`, as their pagination
  documentation says, like the other grouped list methods and
  `resourceInstances`/`relationshipTuples.listDetailed()`. They sent no pagination before, so
  the API returned its own default of 30 records. Pass `perPage` to keep a smaller page.
- **A3**: A key of `.` or `..` in a URL path, such as `environments.delete('proj', '..')`, rejects
  with `RequiredError` before any request, including facts requests proxied through the PDP. URL
  parsing dropped such a segment, and `..` the one before it, so 2.x sent that call as
  `DELETE /v2/projects/proj/`, the project's route.
