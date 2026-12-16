# Migrating to Permit Node SDK 3.0

This guide describes the 3.0 behavior. Compare your actual installed 2.x version: some fixes were
already present in recent 2.x source. Stable IDs below are shared with the scanner and the
changelog.

The inventory compares the official npm 2.7.5 package and the reviewed main source separately.
Published 2.7.5 already had root CJS/ESM exports and the 29 flat methods, but no SDK retry options.
Statements about retained retry or routing behavior refer to reviewed main, not every 2.x release.

## Upgrade and compatibility

### P1 — Dependency and lock

Update the direct `permitio` requirement to 3.0 and regenerate the application lock with your
package manager. Check every workspace, deployment image and independent consumer. Review
transitive pins rather than assuming a successful install migrated application behavior.

Deno, Bun and browser code can pin the version outside `package.json`. Update import specifiers
such as `npm:permitio@2`, `permitio@2` (Bun) and `https://esm.sh/permitio@2`, and the
`permitio` entries in `deno.json` and import maps.

The SDK pins axios 1.22.0, pino 10.4.0 and pino-pretty 13.2.0, but their own ranges let an existing
lock keep older transitive versions. axios 1.22.0 requires follow-redirects 1.16.2 or later, so a
lock that holds 1.16.0 or 1.16.1 (HIGH: GHSA-q3jh-wrc6-jgq8, GHSA-8r9p-f939-6h3c,
GHSA-mrwp-f3q8-3g9p) resolves again when you upgrade. Two known lower floors remain: pino-pretty
13.2.0 allows fast-copy 4.0.x (moderate: GHSA-jggr-w7fw-pc2j, fixed in 4.1.0), and axios's
https-proxy-agent 5.0.1 allows debug 4.0.0 to 4.3.0 (low: GHSA-gxpj-cx7g-858c, fixed in 4.3.1).
Confirm that your lock resolves fast-copy 4.1.0 or later and debug 4.3.1 or later.

2.x used pino 8. If TypeScript code passes its own pino logger to an exported API class, such as
`new UsersApi(permit.config, logger)`, upgrade that pino to 9.8.0 or later. Loggers from older
versions still work at run time, but their type lacks the `msgPrefix` property that pino 10's
`Logger` requires. `new Permit()` takes no logger and needs no change.

If TypeScript 5 reports TS1259 in `pino.d.ts`, set `esModuleInterop` or `skipLibCheck` to `true`.
pino 10's own declarations use a default import of a CommonJS package, and TypeScript 5 turns
`esModuleInterop` off by default for CommonJS output.

### C1 — Supported Node and TypeScript versions

Use Node `>=22.13.0`, including later major versions. The former `>=10` requirement no longer
applies. Check CI, containers, deployment providers and local pins. Validation retains the 22.13.0
and 24.0.0 floors and exercises current releases of Node 22, 24 and 26.

TypeScript projects need TypeScript 5.3 or later. If `tsc` reports TS1005 in
`permitio/build/config.d.ts`, upgrade TypeScript: the 3.0 types use import attributes, which earlier
versions cannot read, and `skipLibCheck` does not hide the error. The 2.x types also compiled with
earlier versions. JavaScript projects are not affected.

### C2 — Imports and modules

Both native CommonJS and ES modules remain supported; there is no forced module conversion.
Use `require('permitio')` or `import { Permit } from 'permitio'`. Both loaders expose named exports.
Root-only package exports already existed in 2.x. If you bypassed them with generated/internal file
paths, review those imports: generated files and the physical runtime layout changed. Do not replace
them with another internal path. The historical generated inventory lists removed declarations.

`IResourceRelationsApi`, `IResourceRolesApi`, `ApiContextLevel` and `PermitContextChangeError` are
now named root exports. Use the grouped clients through `permit.api.resourceRelations` and
`permit.api.resourceRoles`, which have these interface types.

### C3 — Direct use of former transitive dependencies

The SDK no longer brings in `@bitauth/libauth`, `axios-retry`, `lodash`, `path-to-regexp`,
`require-in-the-middle` or `url-parse`. If application code imports these packages, declare and
review its own dependencies.
Do not add them back to Permit. Review dependency changes through the application lock and audit.

## API migration

### A1 — Flat methods are removed

The 29 deprecated methods directly under `permit.api` are absent in 3.0. There are no compatibility
shims or warnings that keep them callable. Below, `api` means `permit.api`; supply the corresponding
typed arguments and await calls as before. Read A3 before adapting consumers of returned values.

| Removed call                                 | Grouped replacement                               |
| -------------------------------------------- | ------------------------------------------------- |
| `api.listUsers()`                            | `(await api.users.list()).data`                   |
| `api.listRoles()`                            | `api.roles.list()`                                |
| `api.listConditionSets(type, page, perPage)` | `api.conditionSets.list({ type, page, perPage })` |
| `api.listConditionSetsRules(page, perPage)`  | `api.conditionSetRules.list({ page, perPage })`   |
| `api.getUser(key)`                           | `api.users.get(key)`                              |
| `api.getTenant(key)`                         | `api.tenants.get(key)`                            |
| `api.listTenants(page)`                      | `api.tenants.list({ page, perPage: 30 })`         |
| `api.getRole(key)`                           | `api.roles.get(key)`                              |
| `api.getAssignedRoles(user, tenant)`         | `api.users.getAssignedRoles({ user, tenant })`    |
| `api.createResource(data)`                   | `api.resources.create(data)`                      |
| `api.updateResource(key, data)`              | `api.resources.update(key, data)`                 |
| `api.deleteResource(key)`                    | `api.resources.delete(key)`                       |
| `api.createUser(data)`                       | `api.users.create(data)`                          |
| `api.syncUser(data)`                         | `(await api.users.sync(data)).user`               |
| `api.updateUser(key, data)`                  | `api.users.update(key, data)`                     |
| `api.deleteUser(key)`                        | `api.users.delete(key)`                           |
| `api.createTenant(data)`                     | `api.tenants.create(data)`                        |
| `api.updateTenant(key, data)`                | `api.tenants.update(key, data)`                   |
| `api.deleteTenant(key)`                      | `api.tenants.delete(key)`                         |
| `api.createRole(data)`                       | `api.roles.create(data)`                          |
| `api.updateRole(key, data)`                  | `api.roles.update(key, data)`                     |
| `api.deleteRole(key)`                        | `api.roles.delete(key)`                           |
| `api.assignRole(data)`                       | `api.users.assignRole(data)`                      |
| `api.unassignRole(data)`                     | `api.users.unassignRole(data)`                    |
| `api.createConditionSet(data)`               | `api.conditionSets.create(data)`                  |
| `api.updateConditionSet(key, data)`          | `api.conditionSets.update(key, data)`             |
| `api.deleteConditionSet(key)`                | `api.conditionSets.delete(key)`                   |
| `api.assignConditionSetRule(data)`           | `api.conditionSetRules.create(data)`              |
| `api.unassignConditionSetRule(data)`         | `api.conditionSetRules.delete(data)`              |

The flat `listTenants(page)` sent only the page, so the API's default of 30 tenants per page
numbered the pages; `perPage: 30` keeps the same tenants on each page. Without a page, use
`api.tenants.list({ perPage: 30 })`. The `listUsers()`, `listRoles()` and
`getAssignedRoles(user, tenant)` replacements request page 1 of 100 rows, where the flat methods
sent no pagination and got the API's first 30 (see A3). With `exactOptionalPropertyTypes`, an
optional field does not accept `undefined`, so when `page` or `tenant` may be `undefined`, write
`api.tenants.list({ ...(page !== undefined && { page }), perPage: 30 })` or
`api.users.getAssignedRoles({ user, ...(tenant !== undefined && { tenant }) })`.

Routing differs for 14 of these replacements. The removed flat methods always called `apiUrl`,
but the grouped `users` and `tenants` clients are facts clients. With `proxyFactsViaPdp` enabled,
these calls go to `pdp` and send `X-Wait-Timeout` and `X-Timeout-Policy` from `factsSyncTimeout`
and `factsSyncTimeoutPolicy`:

- `users`: `get`, `list`, `create`, `sync`, `update`, `delete`, `assignRole`, `unassignRole` and
  `getAssignedRoles`.
- `tenants`: `get`, `list`, `create`, `update` and `delete`.

If a migrated call must keep its 2.x route, make it through a separate `Permit` instance without
`proxyFactsViaPdp`.

### A2 — Method bag, five legacy exports, and context alias

Remove `api.getMethods()`. For callbacks keep the grouped method's receiver with a closure, such as
`const getUser = (key: string) => permit.api.users.get(key)`.

| Removed export         | Replacement                                           |
| ---------------------- | ----------------------------------------------------- |
| `DeprecatedApiClient`  | `permit.api`, or `ApiClient` for direct construction  |
| `IDeprecatedPermitApi` | `IPermitApi`                                          |
| `IDeprecatedReadApis`  | The applicable grouped interface, such as `IUsersApi` |
| `IDeprecatedWriteApis` | The applicable grouped interface, such as `IUsersApi` |
| `ContextTransform`     | Transform context in application code before the call |

Use `permit.config.apiContext.permittedAccessLevel` instead of the removed `ApiContext.level`.
There was no public runtime transform registration API. Do not invent a global-context setter or
register an unused transform. Two additional removed root exports are covered under T1.

### A3 — Returned values and runtime corrections

- Flat `listUsers()` returned an array; grouped `users.list()` returns a page. Read `page.data`.
- Flat `syncUser()` returned the record; grouped `users.sync()` returns `{ user, created }`.
- Flat `assignConditionSetRule()` returned an array; grouped `conditionSetRules.create()` returns
  one record. Existing grouped create already had this shape; it now rejects an empty success body
  instead of returning `undefined`. From 3.1.0 every GET, POST, PUT and PATCH call does so.
- Every grouped method typed `Promise<void>` resolves `undefined`. Five of them returned the
  response body in 2.x, although their type said void: `users.unassignRole()`,
  `roleAssignments.unassign()`, `relationshipTuples.delete()`, `conditionSetRules.delete()` and
  `resourceRoles.deleteRoleDerivation()`. Remove any code that reads their result.
- `users.getAssignedRoles()` is typed like `roleAssignments.list()`: a runtime or optional boolean
  `includeTotalCount` or `detailed` gives the union of both result shapes. `Array.isArray(result)`
  narrows only `includeTotalCount`, because both `detailed` shapes are arrays. For `detailed`,
  pass a literal flag, or narrow each row on a field whose type differs: `typeof row.role` is
  `'string'` (the role key) for plain rows and `'object'` for detailed rows.
- `roles.list()` and `resources.list()` with a runtime or optional boolean `includeTotalCount`
  return the union of the rows and the counted page; 2.x typed them as the rows. Narrow with
  `Array.isArray(result)` before reading `total_count`.
- Ordinary condition-set, tenant, instance, tuple and resource-relation lists keep their declared
  array result, unwrapping a server pagination envelope when required. Do not add `.data` to these
  high-level array results. Generated-only clients can have different result unions.
- `resourceRelations.list()` returned the server's pagination envelope in 2.x while its type said
  `RelationRead[]`; it now returns the relation array. Remove any `.data` read or cast added to
  unwrap the 2.x result: on the array it is `undefined`.
- `users.list()`, `tenants.list()`, `tenants.listTenantUsers()`, `resourceInstances.list()` and
  `relationshipTuples.list()` now request page 1 of 100 records when pagination is omitted, as
  documented. They previously sent no pagination and received the API's default of 30 records.
  Pass `perPage` explicitly if a consumer depends on the smaller page. The scanner reports each
  of these calls that passes no explicit `perPage`. The A1 replacements for `listRoles()` and
  `getAssignedRoles(user, tenant)` likewise return up to 100 rows on page 1 where 2.x got 30;
  the `listTenants(page)` replacement keeps 30 through `perPage: 30`.
- A method that puts a key in the URL path rejects a key of `.` or `..` before any request, with
  an error named `RequiredError` (not a root export) whose `field` names the parameter, such as
  `envId`. URL parsing drops such a segment, and `..` the one before it too, so 2.x sent
  `environments.delete('proj', '..')` as `DELETE /v2/projects/proj/`. Facts requests proxied
  through the PDP are checked the same way. Keys that only contain dots, such as `v1.2` or `...`,
  are sent as before. From 3.1.0 an empty key and a key with a `/` are refused too, and so are
  `?`, `#`, `%`, `\` and control characters in every key but a user key. A user key with `?`, `#`,
  `%2F`, a tab or a line break is refused only when the call goes through the PDP. Pass keys as
  they are, not percent-encoded.

### A4 — Condition filters

`conditionSets.list()` accepts optional `{ type, page, perPage }`; no type lists both kinds.
`conditionSetRules.list()` accepts omitted, empty or partial filters. Both default to page 1 and
100 records per page. `permissionKey: 'write'` filters by the action key/ID; rule create/read
permission is canonical `document:write`. The SDK forwards filters unchanged. Do not confuse a
permission's persisted representation with the GET action filter. Use full typed read records.

## Configuration and errors

### F1 — Effective constructor validation and logging defaults

Use `IPermitOptions` for constructor input. Supply a nonempty token without whitespace/control
characters, after `PERMIT_API_KEY` fallback, and absolute HTTP(S) `pdp`/`apiUrl` URLs. Validate
deployment variables before construction. Base URLs cannot contain literal query (`?`) or
fragment (`#`) components, even empty trailing delimiters. Remove those components rather than
expecting the SDK to strip them. Base URLs must start with `http://` or `https://` (any case) and
contain no backslash. Write `http://host` rather than `http:/host`, `http:\\host` or `https:host`:
the URL parser accepts those spellings, but Axios refuses to send them. Base URLs also cannot
contain whitespace or control characters. 2.x dropped a tab, CR or LF, so a `PERMIT_PDP_URL` read
from a file that ends in a newline worked; trim such values. Existing path prefixes and
encoded path characters such as `%3F` and `%23` remain supported, including existing environment
URL defaults. Logger levels, booleans, timeout and retry values are checked. `timeout` must be
whole milliseconds from 0 to 2147483647: Axios truncated a fraction such as `0.5` to `0`, which
disabled the timeout on Node's native transport and timed the request out at once through
follow-redirects. Invalid effective options throw `TypeError` before HTTP, without echoing
credentials.
Use complete instances from `axios.create()` of axios 1.0.0 or later and a genuine
current-version `ApiContext`, rather than partial mock objects. The instance check requires the
form helpers and interceptor `clear()` methods, which axios 0.27 and earlier do not all have.
Explicit `undefined` is permitted for constructor options.

TypeScript accepts an instance from any axios 1.x version, not only from the 1.22.0 that the SDK
pins. `permit.config.axiosInstance`, `permit.config.pdpAxiosInstance` and
`permit.config.opaAxiosInstance` always have axios 1.22.0 types, so TypeScript rejects them where
the `AxiosInstance` of another version is expected. Use your own reference to the instance there.

Unset `PERMIT_LOG_JSON` still selects JSON lines. Explicit `log.json: false` produced JSON in 2.x
and now selects pretty output. Environment value `false` also selects pretty output; case and
surrounding whitespace are ignored. Update log parsers, or explicitly set `log.json: true`.
Pretty output writes synchronously on the calling thread; blocked stdout can delay the application.
The default JSON output keeps Pino's default destination and is preferred for production collection.
Logs omit raw configuration, credentials, full attributes, request bodies and private errors.
The debug `Permit.io SDK initialized` line carries only the `pdp` and `apiUrl` origins; 2.7.7
also logged their paths and the other client settings.

```ts
// Before (2.x): log.json: false still wrote JSON lines.
import { Permit } from 'permitio';

export const permit = new Permit({ log: { json: false } });
```

```ts
// After (3.0): request JSON lines explicitly; log.json: false now writes pretty text.
import { Permit } from 'permitio';

export const permit = new Permit({ log: { json: true } });
```

PDP, OPA and REST requests send `X-Permit-SDK-Version: node:<SDK version>`, such as
`node:3.0.0`. 2.x sent `node:` followed by the host process's `npm_package_version`: the
application's own version when npm started it, otherwise `unknown`. Update proxies, dashboards and
tests that read this header as the application version.

### F2 — Configuration and API context ownership

SDK-owned settings and nested log/tenancy/retry options are copied and frozen. Construct a new
client to change token, routes or these settings. The config reference is readonly; do not replace
`permit.config` to rotate settings. Caller Axios instances and callbacks stay live.

A supplied initial `ApiContext` is validated and copied. Change selection afterward through
`permit.config.apiContext`, within the key's validated scope, once permissions are available.
Mutating the originally supplied context no longer changes this client. Current CJS/ESM contexts
interoperate; an old-version/plain context is not a supported substitute. Concurrent wrappers
share one scope lookup, and a failed lookup allows a later retry.

Selecting an empty organization, project or environment raises an error. The messages of
`PermitContextError` and `PermitContextChangeError` changed and no longer repeat the selected
value, so match the class instead of the text. `waitForSync()` throws `TypeError` for a negative,
infinite or `NaN` timeout.

`util.inspect()` and `JSON.stringify()` of `permit.config` show the token as `[REDACTED]`;
`permit.config.token` still returns it. A spread copy, `Object.entries()`, `console.table()`,
`structuredClone()` of a copy without the Axios instances, and pino merge objects or child bindings
still expose the token, so do not log them. A token of `[REDACTED]`, as a JSON copy of
`permit.config` carries, throws `TypeError` at construction. Build a new client from the real
token, not from a serialized configuration.

### E1 — PDP errors and non-throwing results

Catch `PermitPDPStatusError` before `PermitConnectionError`: the status class now extends the
connection class. HTTP failures and malformed successful PDP bodies retain the specific status
class with safe `statusCode`/`responseBody`; transport failures have safe cause/code metadata.
Stop matching raw/private error text or assuming raw request/body identity is retained.

```ts
// Before (2.x): check() threw PermitConnectionError for HTTP failures too.
import { Permit, PermitConnectionError, PermitPDPStatusError } from 'permitio';

declare const permit: Permit;
try {
  await permit.check('alice', 'read', 'document');
} catch (error) {
  if (error instanceof PermitConnectionError) console.error('PDP unreachable');
  else if (error instanceof PermitPDPStatusError) console.error('PDP status', error.message);
  throw error;
}
```

```ts
// After (3.0): test the status class first; it now extends the connection class.
import { Permit, PermitConnectionError, PermitPDPStatusError } from 'permitio';

declare const permit: Permit;
try {
  await permit.check('alice', 'read', 'document');
} catch (error: unknown) {
  if (error instanceof PermitPDPStatusError) console.error('PDP status', error.statusCode);
  else if (error instanceof PermitConnectionError) console.error('PDP unreachable', error.code);
  throw error;
}
```

`checkAllTenants()` rejects with these two classes as well. In 2.x it rejected with the raw Axios
error, so replace `error.response?.status` with `error.statusCode` on `PermitPDPStatusError`.
A resource string with more than one `:` raises `PermitError` instead of a plain `Error`, and the
message no longer repeats the string.

With `throwOnError: false`, check failure returns `false`, bulk failure returns one `false` per
input rather than `[]`, permissions return `{}`, and `checkAllTenants()` returns `[]` where 2.x
always rejected; it has no per-call options and follows the SDK setting. These are denial
fallbacks, not proof a policy denied a healthy request. New discovery exceptions are covered in N3.
A per-call `timeout` that is not whole milliseconds from 0 to 2147483647, such as `0.5`, rejects
with `PermitError` before any request in either mode. A `bulkCheck()` slot without a string
`action` and a string or object `user` and `resource`, such as a hole, `null`, a primitive or
`{}`, rejects with `PermitError` before any request in throwing mode, and denies every position
otherwise. Its message is `permit.bulkCheck() requires a check object at every array position`.
A `checks` value that is not an array rejects with `PermitError` in either mode.

### E2 — REST and scope error snapshots

`PermitApiError` is named and non-generic. `originalError` is a detached bounded Axios snapshot,
not the caller's thrown object. `request` is `undefined`; response data and formatted error bodies
are `unknown`. Narrow them before reading fields. Use `status`, `code` and safe cause metadata, and
from 3.1.0 `errorCode`, the API's own code.
Do not rely on sockets, hooks, raw headers/bodies, identity, stacks or private server messages.
Descriptions remove credentials at any length, and request values shorter than 8 characters where
they stand as a whole word, except in a connection failure's own description. Tests and alerts
that look for such a value in an error message, such as a short role key, must match `status`,
`code` or the call's own inputs instead. Non-Axios adapter/hook failures are normalized too. Scope
errors expose safe status/code/cause as `PermitContextError`. Update log pipelines that relied on
raw error or user/resource contents.

```ts
// Before (2.x): the response body was untyped and the raw request was kept.
import { Permit, PermitApiError } from 'permitio';

declare const permit: Permit;
try {
  await permit.api.users.get('alice');
} catch (error) {
  if (error instanceof PermitApiError) {
    console.error(error.originalError.response?.data.detail, error.originalError.request);
  }
  throw error;
}
```

```ts
// After (3.0): narrow the unknown body, and report status and code instead of the request.
import { Permit, PermitApiError } from 'permitio';

declare const permit: Permit;
try {
  await permit.api.users.get('alice');
} catch (error: unknown) {
  if (error instanceof PermitApiError) {
    const body = error.originalError.response?.data;
    const detail =
      typeof body === 'object' && body !== null && 'detail' in body ? body.detail : undefined;
    console.error('Permit API error', { status: error.status, code: error.code, detail });
  }
  throw error;
}
```

## Wire and enforcement review

### W1 — Literal and whole-result validation

Authorization mocks and custom PDPs must return literal booleans. Bulk responses must contain
exactly one valid decision per input, including zero. One malformed member invalidates the whole
bulk, permissions or all-tenant result; no partial allow result is accepted. All-tenant entries
require `allow: true` and a string tenant key. Permission entries validate arrays/details, default
missing permissions/attributes, and omit nullable optional members. Legal own dictionary keys and
additive fields survive. Update truthy/incomplete fixtures and verify the live policy contract.
In 2.x a missing or falsy `allow`, as in an OPA `{ result: {} }`, was `false`, and a truthy
non-boolean `allow` such as `1` or `'false'` was returned as-is, by check and in each bulk entry.
Both now raise `PermitPDPStatusError` (or the denial fallback in non-throwing mode).
Sparse bulk slots reject before partial dispatch. `useOpa: true` on bulk/permission queries now
rejects through their configured throw/deny policy instead of being ignored; only check supports it.

```ts
// Before (2.x): truthy, missing and short PDP replies were accepted as decisions.
export const checkReply = { allow: 1 };
export const opaReply = { result: {} };
export const bulkReply = { allow: [{ allow: true }] }; // for two checks
```

```ts
// After (3.0): literal booleans, and exactly one decision per bulk input.
export const checkReply = { allow: true };
export const opaReply = { result: { allow: false } };
export const bulkReply = { allow: [{ allow: true }, { allow: false }] }; // for two checks
```

### W2 — OPA request hooks now receive JSON text

The SDK serializes enforcement bodies before Axios merging to preserve legal `__proto__` and
`constructor` own keys. Supplied OPA interceptors/transforms receive a JSON string, including the
OPA input envelope. Parse/edit/stringify that text if a hook changes it; do not access it as a raw
object. Direct caller requests keep the caller's own shape. Circular/unsupported serialization
inputs produce safe `PermitError` before HTTP, or the operation's configured denial fallback.
Review custom adapters/hooks manually; the scanner cannot prove their transformations correct.

A hook registered with `opaAxiosInstance.interceptors.request.use(addRegion)` changes like this:

```ts
// Before (2.x): the hook received the OPA input envelope as an object.
import type { InternalAxiosRequestConfig } from 'axios';

export function addRegion(config: InternalAxiosRequestConfig) {
  config.data.input.context.region = 'eu';
  return config;
}
```

```ts
// After (3.0): the hook receives JSON text; parse, edit and serialize it again.
import type { InternalAxiosRequestConfig } from 'axios';

export function addRegion(config: InternalAxiosRequestConfig) {
  if (typeof config.data === 'string') {
    const body: { input?: { context?: Record<string, unknown> } } = JSON.parse(config.data);
    if (body.input?.context) body.input.context['region'] = 'eu';
    config.data = JSON.stringify(body);
  }
  return config;
}
```

The OPA URL keeps a PDP path prefix as a directory: `pdp: 'http://gateway/pdp'` gives
`http://gateway:8181/pdp/v1/data/permit/`, where 2.x requested
`http://gateway:8181/pdpv1/data/permit/`. If you use `useOpa: true` with a path-prefixed PDP URL,
update gateway routes and OPA mocks that matched the old path.

### W3 — All-tenants requests

`checkAllTenants(user, action, resource, context?, sdk?)` keeps its public call shape. Its request
sends actual normalized JSON input/context with SDK Authorization/language headers to
`allowed/all-tenants`; these are not misplaced body header/params objects. It parses
`allowed_tenants` and validates every grant. It does not inject the default resource tenant for
an all-tenant query. Update wire mocks and custom proxy expectations; keep authorization semantics.

### W4 — Retries and shared timeout budget

Retries are opt-in, as on reviewed main; published 2.7.5 had no SDK retry options. `maxRetries`
counts retries after the initial attempt. SDK REST POST/PATCH
writes are excluded even if listed. A cancelled request or an invalid configuration is not retried,
whatever a retry condition returns. PDP/OPA authorization POST can retry when enabled.
Caller-owned retries/redirects remain the caller's responsibility.

The default retry condition retries a response-less error only for `ERR_NETWORK`, `ECONNRESET`,
`ECONNREFUSED`, `ECONNABORTED`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `ENETUNREACH` and
`EHOSTUNREACH`. 2.7.6 and 2.7.7 retried every response-less error. A host name that does not
resolve (`ENOTFOUND`), such as a stopped PDP container in Docker Compose, or an error with no code
now fails on the first attempt. To retry more codes, pass a `retryCondition`, as the README's
Retry Configuration section shows.

A custom `retryCondition` no longer receives the Axios error, which 2.7.6 and 2.7.7 passed: its
`config.headers` hold the API key, so logging it exposed the key. The function now receives an
`IRetryConditionError`, a plain object with only these fields, under the same names:

- `code`;
- `response.status` and `response.headers['retry-after']`; `response` is absent when no response
  arrived;
- `config.method`.

A function that reads only these and returns `true` or `false` needs no change, unless its
parameter is typed as `AxiosError`: remove that type or use `IRetryConditionError`. TypeScript
reports every other field. JavaScript does not: `message`, the top-level `status`, `config.url`,
`response.data` and other response headers are now `undefined`, and `axios.isAxiosError()` returns
`false`, so the function can decide differently or throw. Decide from `code` and `response.status`
instead, and use `pdpRetry` for a rule that applies to PDP calls only.

The function must return `true` or `false`. 2.7.6 and 2.7.7 accepted any value and awaited a
Promise. In 3.0 any other result fails the request, and the error says
`Invalid retry.retryCondition result: expected a boolean.` instead of why the request failed. Two
common cases are an `async` function, and `error.response && error.response.status === 503`, which
gives `undefined` when no response arrived; write `error.response?.status === 503` instead.

```ts
// Before (2.x): the function received the Axios error and read its message.
import { Permit } from 'permitio';

export const permit = new Permit({
  token: 'your-api-key',
  retry: {
    retryCondition: (error) =>
      error.message.includes('ECONNREFUSED') || error.response?.status === 503,
  },
});
```

```ts
// After (3.0): the function reads the transport code; the status check is unchanged.
import { Permit } from 'permitio';

export const permit = new Permit({
  token: 'your-api-key',
  retry: {
    retryCondition: (error) => error.code === 'ECONNREFUSED' || error.response?.status === 503,
  },
});
```

A positive timeout covers failed attempts plus delays; each retry receives the remaining Axios
timeout. Caller adapters must honor it; arbitrary hooks are not interrupted by a wall-clock timer.
A request that used up its timeout is not retried, even when `retryCondition` returns `true`;
2.7.6 and 2.7.7 gave each attempt the full timeout, so they retried such a request.
Per-call timeout `0` disables that timeout instead of falling through to the configured value.
SDK timeout applies to PDP/OPA; REST/Elements use the caller transport's timeout defaults or, from
3.1.0, `apiTimeout`.
When less than 1 ms of the budget remains, no further retry is sent and the last error is thrown.
A `Retry-After` longer than `maxDelay` also stops retrying and throws that response's error;
2.7.6 and 2.7.7 retried after `maxDelay`, before the server allowed it. Raise `maxDelay` to wait
longer. A shorter `Retry-After` on any retried response is waited exactly.

Timeouts are whole milliseconds from 0 to 2147483647. A supplied `axiosInstance`,
`pdpAxiosInstance` or `opaAxiosInstance` whose default `timeout` is fractional, such as `0.5`, fails
each request that uses that default before sending it, so set a whole value. An SDK or per-call
`timeout` replaces the `pdpAxiosInstance` and `opaAxiosInstance` defaults, and `apiTimeout` the
`axiosInstance` default.

### W5 — Injected Axios ownership

REST/Elements use `axiosInstance`; PDP has an internal transport; OPA uses `opaAxiosInstance`.
npm 2.7.5 sent PDP calls through `axiosInstance`, so its proxy, agents and interceptors applied
to them. 2.7.6 and 2.7.7 already used an internal Axios instance, so upgrades from 2.7.6 or
later see no change there. From 3.1.0, pass `pdpAxiosInstance` to use your own proxy, agents and
interceptors for PDP calls; it can be the same instance as `axiosInstance`.
The SDK no longer registers handlers or rewrites caller defaults. Direct caller requests get no
SDK retries/logging. Current adapters, transforms, interceptors and default headers stay live on
every SDK attempt, including both Axios module entries. Explicit SDK Bearer credentials/routes
prevail over default Basic auth, `baseURL` or `allowAbsoluteUrls: false`. Intentional caller hooks
can still rewrite requests. Review applications relying on old shared-client pollution or doubled
retry policies. Explicit SDK routing precedence is retained from reviewed main.

### W6 — Context and snapshots

Per-check context now overrides call context, which overrides existing internal global context.
Review policies or fixtures that depended on per-check context being ignored. Legal own context
keys survive; request inputs are normalized without mutating the caller's resource. Filtering
uses a synchronous object-array snapshot. No new public global context registration API is added.

## Type review

### T1 — Removed symbols and generated models

Replace root `EnvironmentCopyConflictStrategyEnum` with `EnvironmentCopyConflictStrategy`.
Replace root `Statistics` with `EnvironmentStatistics`, which has the same fields plus a required
`mau`. Together with A2, exactly seven root names were removed from the reviewed main baseline. The
generated derivation-settings name becomes `RoleDerivationSettings` and is available from `permitio`
alongside the resource-role method contracts. Other generated-only internal imports need review.
Resource-role and `granted_to` dictionaries use current named models. Review the historical
[generated inventory][inventory] and compile against the final package, not its old counts.

Required fields include `ResourceInstanceCreate.tenant`, `ResourceInstanceRead.tenant/tenant_id`,
`RoleAssignmentRemove.tenant` and generated-only `UserRoleRemove.tenant`. Supply actual tenants in
typed fixtures. Role inheritance remains optional.

These types changed on records that 2.x already returned or accepted. T3 lists the result fields
that can now be `null`:

- `RelationshipTupleRead.object_id` is optional.
- `jwks` on environment create, read and update is a `JwksConfig`. The key set that 2.x typed there
  is its inner `jwks`.
- `roles` and `relations` on `ResourceCreate`, `ResourceUpdate` and `ResourceReplace`, and `roles`
  on `ResourceRead`, are typed maps instead of `object`.
- `ResourceId` and `ParentId` are `string`; in 2.x they were empty interfaces.
- Free-form fields, such as `attributes` on roles, actions and write bodies, are
  `{ [key: string]: any }` instead of `object`, so you can read a key without a cast.

Server-generated array/envelope unions and generated removals do not imply backend route removal.

```ts
// Before (2.x): the old enum name, and no tenant on instance creation or role removal.
import {
  EnvironmentCopyConflictStrategyEnum,
  type ResourceInstanceCreate,
  type RoleAssignmentRemove,
} from 'permitio';

export const strategy = EnvironmentCopyConflictStrategyEnum.Fail;
export const instance: ResourceInstanceCreate = { key: 'doc-1', resource: 'document' };
export const removal: RoleAssignmentRemove = { user: 'alice', role: 'viewer' };
```

```ts
// After (3.0): the new enum name, and the tenant each record belongs to.
import {
  EnvironmentCopyConflictStrategy,
  type ResourceInstanceCreate,
  type RoleAssignmentRemove,
} from 'permitio';

export const strategy = EnvironmentCopyConflictStrategy.Fail;
export const instance: ResourceInstanceCreate = {
  key: 'doc-1',
  resource: 'document',
  tenant: 'default',
};
export const removal: RoleAssignmentRemove = { user: 'alice', role: 'viewer', tenant: 'default' };
```

### T2 — Unspecified bulk results

`users.bulkUserCreate`, `bulkUserDelete`, `bulkUserReplace`,
`relationshipTuples.bulkRelationshipTuples` and `bulkUnRelationshipTuples` return `object`.
Their old request-payload result types were incorrect. Do not read synthetic counts, operation
arrays or processing reports; verify persisted outcomes through readbacks when needed.

```ts
// Before (2.x): the result was typed as the request payload.
import { Permit } from 'permitio';

declare const permit: Permit;
const result = await permit.api.users.bulkUserCreate([{ key: 'alice' }, { key: 'bob' }]);
console.log(result.operations.length);
```

```ts
// After (3.0): the result is unspecified; read back the records you depend on.
import { Permit } from 'permitio';

declare const permit: Permit;
await permit.api.users.bulkUserCreate([{ key: 'alice' }, { key: 'bob' }]);
const alice = await permit.api.users.get('alice');
console.log(alice.key);
```

### T3 — Strict consumer types

The API returns `null` in many optional fields that have no value. The 2.x types left this out, so
code could compile and then fail on a `null`. The 3.0 types include it. With strict null checks,
`tsc` now reports code that reads such a field after checking only for `undefined`.

Make one change: compare with `== null` instead of `=== undefined`, and with `!= null` instead of
`!== undefined`. Both `null` and `undefined` equal `null` in that comparison. Optional chaining
(`?.`) and `??` already handle both and need no change.

```ts
// Before (2.x): the types had no null, so this compiled and failed for a null description.
import { Permit } from 'permitio';

declare const permit: Permit;
const role = await permit.api.roles.get('editor');
const label = role.description === undefined ? role.name : role.description.trim();
console.log(label);
```

```ts
// After (3.0): one check covers null and undefined.
import { Permit } from 'permitio';

declare const permit: Permit;
const role = await permit.api.roles.get('editor');
const label = role.description == null ? role.name : role.description.trim();
console.log(label);
```

These fields can now be `null` in results that 2.x already returned. Records nested in them follow
the same rule, such as the actions inside a resource.

| Result                                        | Fields that can be `null`                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| User                                          | `email`, `first_name`, `last_name`, `attributes`                                                        |
| Tenant                                        | `description`, `attributes`                                                                             |
| Role, resource role                           | `description`, `permissions`, `attributes`, `extends`, `granted_to`                                     |
| Role assignment                               | `tenant`, `resource_instance`, `resource_instance_id`                                                   |
| Detailed role assignment                      | `resource_instance`                                                                                     |
| Relationship tuple                            | `object_id`, `subject_details`, `relation_details`, `object_details`, `tenant_details`                  |
| Resource                                      | `urn`, `description`, `type_attributes`                                                                 |
| Resource instance                             | `attributes`, `relationships`                                                                           |
| Resource action, resource action group        | `description`, `attributes`                                                                             |
| Resource attribute, resource relation         | `description`                                                                                           |
| Condition set                                 | `description`, `resource_id`, `resource`, `parent_id`                                                   |
| Project                                       | `description`, `urn_namespace`, `settings`, `active_policy_repo_id`                                     |
| Environment, environment statistics           | `description`, `custom_branch_name`, `jwks`, `settings`, `avp_policy_store_id`                          |
| API key, also from `environments.getApiKey()` | `project_id`, `environment_id`, `name`, `secret`, `created_by_member`, `last_used_at`, `env`, `project` |
| `permit.elements.loginAs()`                   | `error`, `error_code`, `token`, `extra`, `element_bearer_token`                                         |

You can still pass a user from the API to `permit.check()` and the other checks: `IUser` accepts a
`null` `email` or `attributes`, and the SDK leaves it out of the request. Request types also accept
`null` where the API does.

Constructor input is `IPermitOptions`; effective config is readonly `IPermitConfig`. Narrow unknown
error data and shape unions. `roleAssignments.list()` correctly reflects literal, dynamic, optional
and correlated detail/count flags; its existing wire behavior is retained. Prefer `listDetailed()`
when a guaranteed detailed envelope is appropriate. With `exactOptionalPropertyTypes`, omit absent
generated properties instead of explicitly setting `undefined`; constructor options are different.
Downstream projects are not forced to adopt the SDK's compiler flags. Import `CheckConfig`,
`ICheckQuery`, `IUserPermissions` and the named pagination/list result contracts from `permitio`
for explicit call and result annotations. `FormattedAxiosError` describes sanitized REST
diagnostics; its `error` body remains unknown until narrowed.

The declarations use `ErrorOptions`, which TypeScript defines in its ES2022 library. A project
that sets `skipLibCheck: false` needs `target` or `lib` at ES2022 or later; with an older library,
`tsc` reports TS2304 for that name.

Classes that implement the exported interfaces no longer compile until they add the new members.
`IPermitClient` gains `checkUrl`, `getAuthorizedUsers`, `getUserTenants`,
`getLocalRoleAssignments` and `filterObjects`, and its `config` is readonly. `IPermitApi` loses
the flat methods (A1) and gains `apiKeys`, `auditLogs`, `proxyConfigs`, `userAttributes`,
`userInvites`, `groups` and `pdps`. Grouped client interfaces gain members too:
`ITenantsApi.addUser`, `IRolesApi.bulkCreateOrReplace`, `IEnvironmentsApi.copyAsync` and
`getCopyResult`, and `listDetailed` on `IRoleAssignmentsApi`, `IResourceInstancesApi` and
`IRelationshipTuplesApi` (in 2.x the last two were reachable only as `IPermitApi` property types).
Version 3.1.0 adds `accessRequests` to `IPermitApi`, `accessRequests` and `operationApprovals` to
`IPermitElementsApi`, `assignGroup` and `removeGroup` to `IGroupsApi`, `refreshPdp` to `IPdpsApi`,
`bulkCreate` and `bulkDelete` to `ITenantsApi`, and `bulkReplace` and `bulkDelete` to
`IResourceInstancesApi`.
A typed test double such as `const tenants: ITenantsApi = { ... }` needs the new members as well.
Prefer wrapping a real `Permit` instance to reimplementing these interfaces.

`IUsersApi`, `ITenantsApi` and `IResourceInstancesApi` methods that return user, tenant or
resource-instance records take `<Attributes extends object = object>`: `list`, `get`, `getByKey`,
`getById`, `create` and `update` on all three, `IUsersApi.sync`, `ITenantsApi.addUser`,
`ITenantsApi.listTenantUsers` and `IResourceInstancesApi.listDetailed`. Implementers and typed
mocks such as `Pick<IUsersApi, 'get'>` must declare the same type parameter; the 2.x signature
`get(key: string): Promise<UserRead>` now fails with TS2416 or TS2322. Match the interface's
return type, such as `Promise<UserRead<Attributes>>`. A fixture typed with the default needs
`as UserRead<Attributes>`, because the caller chooses the shape. Callers need no change: the
parameter defaults to `object`.

## Additions, not compulsory replacements

### N1 — Groups

Ten GA Groups wrappers preserve full envelopes and typed key/ID behavior. `assignGroup()` and
`removeGroup()`, which put one group's members in another group, need 3.1.0 or later. Adopt these
operations only when needed; they are not replacements for every role.

### N2 — Membership, detailed reads and refresh

`tenants.addUser()` creates a new user; an existing user is a duplicate error, not a generic
membership association. Three `listDetailed()` methods preserve their full detailed envelopes.
These operations always use the control plane even with facts proxying or waitForSync enabled.
`pdps.refresh({ reason })` refreshes every PDP of the environment, and from 3.1.0
`pdps.refreshPdp(pdpId)` refreshes one. Both return an acknowledgement, not reload completion. Do
not treat acknowledgements as synchronization guarantees.

### N3 — Permission context, discovery and filtering

Permission context uses the fifth `getUserPermissions()` config argument. `getAuthorizedUsers()`
returns a validated full envelope for container/cloud PDP contracts. `getUserTenants()` is
role-derived tenant discovery, not general membership. Use it with a container PDP: the cloud PDP
publishes the endpoint too, but the SDK is not tested against it there.
An unavailable 404, 405
or 501 always rejects with actionable status, including non-throwing mode. New discovery/filter
`useOpa` always rejects. Other operational failures follow their documented error policy:
normalized empty authorized-user envelope, or empty tenant/filter arrays in non-throwing mode.

`filterObjects()` evaluates one dense readonly array through bulk decisions, preserving original
identity, order and duplicates. Only known resource fields are dispatched. Object request context
overrides call context; extra application fields remain in returned objects only. Empty inputs do
not bypass unsupported-option validation. AuthZEN remains deferred; `checkUrl()` is available on
container PDPs.

### Other additions

These additions are also optional; see the changelog and README for details:
`getLocalRoleAssignments()` for container PDPs; `permit.api.apiKeys`,
`proxyConfigs`, `userAttributes`, `auditLogs` and `userInvites` (whose `approve()` reports every
HTTP 400 with a generic message); `roles.bulkCreateOrReplace()`;
`environments.copyAsync()` and `getCopyResult()`; the `users.list()` options `searchOperator` and
`includeResourceInstanceRoles`; and `tenants.list({ includeTotalCount: true })`, which returns
the complete page.

## What scanning cannot certify

The read-only scanner identifies supported syntax and local Permit binding provenance. A COMPLETE
report means traversal/parsing completed for declared supported inputs, not that an application is
semantically migrated. Always review constructor environment values, authorization policy/results,
OPA hooks, error/log consumers, returned values, generated types, timeouts and external code.
REVIEW_REQUIRED marks unresolved/dynamic/escaped SDK sites. INCOMPLETE means some declared input
was not covered; the skill's SKILL.md lists the exact causes, and each report names its failures
and excluded paths.
The scanner never executes target code, scripts, configuration modules or target dependencies.

[inventory]: https://github.com/permitio/permit-node/blob/90b49a1878f0/openapi/MIGRATION.md

## Complete migrated consumer

Both entry styles are supported. Validate the effective token; this example performs only a read.
The environment key selects its scope automatically. Broader keys need an allowed environment
selection through `permit.config.apiContext` after scope initialization.

```ts
import { Permit, PermitApiError } from 'permitio';

async function listUsers() {
  const token = process.env['PERMIT_API_KEY'];
  if (!token || /[\s\p{Cc}]/u.test(token)) {
    throw new Error('Set PERMIT_API_KEY to a nonempty whitespace-free API key.');
  }
  const permit = new Permit({ token });
  try {
    const page = await permit.api.users.list({ page: 1, perPage: 20 });
    return page.data;
  } catch (error: unknown) {
    if (error instanceof PermitApiError) {
      console.error('Permit users read failed', { status: error.status, code: error.code });
    }
    throw error;
  }
}

void listUsers();
```

For CommonJS, use `const { Permit, PermitApiError } = require('permitio')` and the same grouped
calls. Strict CJS/ESM fixtures and private loopback tests validate the packed entries.

## Migrate with an agent

The package contains [the customer migration skill](skills/permit-node-3-migration/SKILL.md).
Copy the whole `skills/permit-node-3-migration` directory from the package into your agent's skill
directory. Install its locked scanner prerequisites (TypeScript and semver) with lifecycle scripts
disabled; SKILL.md gives the pnpm version this requires and the exact commands. Then run its
read-only scanner against the application directory.
Review the stable IDs above alongside the scanner's findings and coverage limitations. The scanner
does not perform edits, network calls or execute application code. A clean scan does not replace
policy, transport, generated-type and real consumer verification.
