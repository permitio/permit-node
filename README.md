![Node.png](imgs/Node.png)

Upgrading from 2.x? Read the [2.x-to-3.0 migration guide](MIGRATION.md) and the
[customer agent skill](skills/permit-node-3-migration/SKILL.md).

# Permit.io client for Node.js

Node.js client library for the Permit.io full-stack permissions platform.

## Supported runtimes

Node.js 22.13.0 or newer is supported, including later major versions.
CI retains the 22.13.0 and 24.0.0 floors and tests current releases of Node 22, 24 and 26.
The package provides both
CommonJS (`require`) and ES module (`import`) entry points.

TypeScript projects need TypeScript 5.3 or newer.

## Installation

```
npm install permitio
```

See the [3.0 migration guide](MIGRATION.md) for grouped API replacements and removed exports.

## Development

Use the Node version in `.nvmrc` and pnpm 12.27.0, pinned in `package.json`.
Install pnpm with `npm install --global --ignore-scripts pnpm@12.27.0`. Then run:

```sh
pnpm audit --prod --audit-level=moderate
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm verify
```

Installs disable lifecycle scripts, so builds and hook setup are explicit. Run `pnpm hooks:install`
to install prek for the current checkout without changing sibling worktree hooks. New dependency
versions must be at least 7 days old; direct dependencies are saved with exact versions.

`pnpm test` runs the unit and module-import suites without a Permit backend.
`pnpm test:codegen` tests the generator guard without Java; `pnpm check:codegen` also
regenerates the fixture and requires Java 17. `pnpm check:openapi` regenerates the reviewed
production snapshot twice and verifies committed output. See [OpenAPI generation](openapi/README.md)
and its [migration inventory](openapi/MIGRATION.md).

Test commands save native Vitest reports and execution summaries in `.test-results/`. The gate
requires collected files and executed tests in every selected suite, and rejects unexpected skips.
Backend commands exit with `UNAVAILABLE` and a nonzero status when `PDP_API_KEY` is absent.
Absent optional organization/project keys and disabled direct OPA checks are named `UNAVAILABLE`
limitations; a supplied key with the wrong scope fails. A run with these limitations reports
`PARTIAL`, with passed execution counted separately. CI runs backend checks against the cloud
control plane and a pinned local PDP; fork and Dependabot runs explicitly report unavailable
backend coverage.

`pnpm coverage` measures all authored runtime TypeScript, including API wrappers, enforcement,
configuration and utilities. Generated OpenAPI clients and test files are excluded. Text, HTML,
LCOV and JSON summaries are saved in `coverage/`; this measured scope has no percentage threshold.

## Release

The shared candidate workflow builds the package from the committed version, validates the
package metadata and file allowlist, and records its archive hash and source identity. Required
quality checks cover lint, strict types, local unit/tooling tests, generated contracts, workflow
security, and external packed ESM/CommonJS customers on Node 22.13.0, 24.0.0, and current
Node 22, 24 and 26 releases. The customer
fixtures also compile with TypeScript 5.3, 5.9, 6 and 7 under Node16, NodeNext and Bundler
resolution.
Both runtime entry points expose named exports. The ESM declarations re-export the CommonJS ones,
so TypeScript sees one set of types, but each bundle defines its own runtime classes; see
[Logging and errors](#logging-and-errors) for matching errors across the two. Dependency security
scans the same archive on both Node floors.

To release, create a GitHub Release. The release workflow then runs the candidate's tests, builds
the archive, scans its dependencies and publishes it to npm with trusted publishing.

The release workflow normalizes semantic-version tags, including an optional `v` prefix, and
requires the resulting version to match the reviewed package version.
Its production job downloads and revalidates the tested/scanned archive, then uses npm Trusted
Publishing with lifecycle scripts disabled. It does not build, change the version or repack.
A stable release gets the `latest` dist-tag and must be newer than the current `latest`; a
prerelease gets its first identifier, which must be `alpha`, `beta` or `rc`.
Each release, or failed release, posts to the R&D Slack channel through
`PERMITIO_RND_SLACK_WEBHOOK_URL`; [Contributing](.github/CONTRIBUTING.md) describes the Slack
secrets.

Release builds include a CycloneDX SBOM generated from the lockfile. Before npm publication, the
publish job records two GitHub attestations for the archive: its build provenance and that SBOM.
After publication, it downloads the npm tarball, checks its SHA-256 against the candidate, and
verifies the provenance with `gh attestation verify`. To verify an archive yourself:

```sh
gh attestation verify permitio-<version>.tgz --repo permitio/permit-node
```

Repository check, production approval, release tag and npm publisher settings require the separate
owner setup described in [Contributing](.github/CONTRIBUTING.md). Workflow
source alone does not configure those protections. Actual merge, tag creation and publication
also require separate authorization.

See [Contributing](.github/CONTRIBUTING.md) for scan commands and reports.

## Constructor Configuration

The constructor accepts `IPermitOptions`. Omitted values use environment variables and SDK
defaults. A nonempty token is required after `PERMIT_API_KEY` fallback; tokens are opaque strings
and cannot contain whitespace or control characters. PDP and REST URLs must be absolute HTTP(S)
URLs without literal query (`?`) or fragment (`#`) components, including empty delimiters.
They must start with `http://` or `https://` (any case) and contain no backslash: the URL parser
reads `http:/host`, `http:\\host` and `https:host` as `http(s)://host`, but Axios refuses to
send them. Whitespace and control characters are rejected too, including the trailing newline a
value read from a file can carry. Path prefixes and encoded path characters such as `%3F` and
`%23` remain supported.
A user name or password in `apiUrl` or `pdp` is sent as Basic auth in place of the API key. REST
calls then fail with 401, and the SDK logs a warning for `apiUrl` when the client is created. In
`pdp`, only `useOpa` checks can use them, for an OPA server behind Basic auth.
Omitted `pdp` and `apiUrl` use the existing `PERMIT_PDP_URL` and `PERMIT_API_URL` defaults. Invalid
settings throw before the SDK creates a logger or transport, with errors that omit caller values.

Since 3.0, `permit.config` settings and their SDK-owned nested objects are frozen. Configure tokens,
URLs, logging, tenancy and retry settings at construction time. Supplied Axios instances and
retry callbacks remain caller-owned and live; their defaults, interceptors and mutable callback
state can still change.

A supplied `apiContext` is copied into an independent SDK-owned context, preserving its initial
permissions and selection. It no longer retains the supplied object's identity. Seed known
permissions with `_saveApiKeyAccessibleScope()` to skip the scope lookup; the SDK does not check
them against the key. Make later context changes through `permit.config.apiContext`. Concurrent
first REST calls share one scope lookup per SDK. A failed initial lookup rejects its waiting calls
and allows a later retry. Invalid hierarchical scope replies are rejected atomically, and late
replies preserve explicit context changes.

### Timeouts

Both options are whole milliseconds, and `0` turns the timeout off:

```typescript
import { Permit } from 'permitio';

const permit = new Permit({
  token: process.env.PERMIT_API_KEY,
  timeout: 1000, // permission checks and other PDP or OPA requests
  apiTimeout: 15_000, // REST, Elements and the facts requests sent through the PDP
});
```

`apiTimeout` can also come from `PERMIT_API_TIMEOUT`; the option wins. Without either, a request to
the Permit API has no limit, unless your `axiosInstance` has a default `timeout`. `apiTimeout`
replaces that default, as `timeout` replaces the one of `pdpAxiosInstance` and `opaAxiosInstance`.

The limit is on the wait for the answer, and then for more of it: an answer that keeps arriving is
not cut off. It applies to each request, retries included, and the first REST call can make one
more request, to look up the scope of the API key. A REST call that gets no answer in time throws
`PermitApiError` with the code `ECONNABORTED` and an undefined `status`. When the answer started
but stopped part way, the error has the `status` of that answer. When it is the scope lookup that
gets no answer in time, the call throws `PermitContextError` with the same code.

Keep every wait that the server does for you shorter than `apiTimeout`. `factsSyncTimeout`,
`waitForSync()` and the `wait` of `environments.copyAsync()` and `getCopyResult()` are in seconds,
and a PDP without a facts timeout waits up to 10 seconds on its own. When the request times out
first, the call throws, although the write can be done.

## Retry Configuration

The SDK includes built-in retry support for transient failures. Retries are **opt-in**:
they are **off** unless you pass a `retry` config (or `retry: { enabled: true }`).

When enabled, the defaults are:

- **3 retries** (up to 4 total attempts) with exponential backoff
- Retries on status codes `408`, `429`, `500`, `502`, `503` and `504`, and on response-less
  errors with the transient network codes `ERR_NETWORK`, `ECONNRESET`, `ECONNREFUSED`,
  `ECONNABORTED`, `ETIMEDOUT`, `EAI_AGAIN`, `EPIPE`, `ENETUNREACH` and `EHOSTUNREACH`
- Honors a `Retry-After` header on any retried response, such as `429` or `503`: the retry waits
  exactly that long, without backoff or jitter. When the header asks for longer than `maxDelay`
  (default 30 seconds) or than the timeout budget has left, the SDK stops retrying and throws
  that response's error. Set `respectRetryAfter: false` to ignore the header and use the backoff.

`maxRetries` is the number of retries _after_ the initial request, so the default of `3` means
up to 4 total requests.

> **Behavioral note**
>
> - Retries are opt-in — providing a `retry` config object turns them on; omitting it (or
>   passing `retry: false`) leaves them off.
> - When enabled, PDP/OPA calls additionally retry `POST` because authorization queries are
>   idempotent.
> - SDK retries never repeat REST `POST` or `PATCH`, even when listed in `retryMethods`. The
>   default idempotent methods remain `GET`, `HEAD`, `OPTIONS`, `PUT` and `DELETE`.
> - Retried REST `PUT` and `DELETE` requests are at-least-once. When the server applies an
>   attempt but its response is lost (a connection reset, or a `502` or `504` from a gateway), the
>   retry replays it. A replayed `DELETE` then throws a `404` `PermitApiError` for a delete that
>   succeeded, and a replayed `PUT` reports an object an earlier attempt created as replaced.
>   Leave `PUT` and `DELETE` out of `retry.retryMethods` when the outcome must be exact.
> - Without `pdpRetry` too, a PDP request is sent again at once, within its `timeout`, when it
>   fails with `ECONNRESET` or `EPIPE` before any answer because the server had closed the idle
>   connection. This is not a retry: `maxRetries` and `retryCondition` do not apply. There is no
>   second send on a connection that other code used last, such as a facts request sent through the
>   PDP, with an adapter that has no Node.js socket, or for `useOpa` checks and REST calls.
> - Cancellation and invalid request configuration are never retried, even with a custom
>   predicate. Other response-less errors, such as `ENOTFOUND` when a host name does not
>   resolve, or an error with no code, are not retried by the default predicate; 2.7.6 and 2.7.7
>   retried every response-less error. A custom `retryCondition` can add codes back, as below.

Retry options are checked when the SDK is constructed. Counts must be nonnegative safe integers;
delays must be finite milliseconds from 0 through 2,147,483,647; the backoff multiplier must be
finite and at least 1. Retry predicates must return a boolean. Invalid configuration fails with
an actionable error instead of silently accepting a malformed policy.

Since 3.0, failed attempts and backoff consume **one Axios timeout budget**. Each retry gets the
remaining timeout, and a delay that exhausts the budget prevents another attempt. The SDK `timeout`
option applies to PDP/OPA; REST and Elements use `apiTimeout`. A timeout
of 0 disables the deadline; omitted SDK timeouts preserve caller defaults. This changes the earlier
behavior that reset the full timeout for every retry. Axios adapters must honor the timeout;
arbitrary caller interceptors or adapters are not interrupted by an SDK wall-clock deadline.

A supplied `axiosInstance` serves REST and Elements; `pdpAxiosInstance` serves the PDP and
`opaAxiosInstance` serves OPA, which answers `useOpa` checks. The SDK keeps
these caller instances unchanged and delegates every attempt through their live adapters,
transforms and interceptors, including when the SDK and supplied Axios client use different
CommonJS/ESM entry points. Caller default headers remain live on every attempt. Two SDK instances
can share a client while retaining separate routes, Bearer tokens, logging and SDK retry policies.
SDK requests explicitly allow their configured absolute URLs even when the caller default
`allowAbsoluteUrls` is false, so a caller base URL cannot prefix or reroute an SDK destination.
Direct caller requests retain that caller restriction and remain usable and acquire no SDK retries.
Default Basic credentials cannot replace an explicit
SDK Bearer token. Intentional caller hooks can still rewrite request configuration, including
headers and transforms; caller-owned retry or redirect behavior remains the caller's responsibility.
Since 3.0, the SDK serializes enforcement request bodies before dispatch so legal JSON dictionary
keys such as `__proto__` and `constructor` survive Axios merging. A request interceptor or
transform of a supplied PDP or OPA instance receives **JSON text**. For OPA it includes the
`{ input: ... }` envelope.
To edit it, parse the text, update the parsed object, and return serialized JSON. Earlier hooks
that expected a raw object must be updated. Direct caller requests retain their own data shape.
Circular references and unsupported JSON values raise a contextual `PermitError` before HTTP;
explicit non-throwing authorization mode retains its deny result. The raw serialization exception
and input are omitted from diagnostics.

There are no SDK registrations on supplied instances to dispose of.

To reach the PDP through a proxy, or with a private CA, an agent or interceptors, supply
`pdpAxiosInstance`. Without it, PDP requests use an internal Axios instance. Add `axios` to your
own dependencies for the import:

```typescript
import { readFileSync } from 'node:fs';
import { Agent } from 'node:https';

import axios from 'axios';
import { Permit } from 'permitio';

const httpsAgent = new Agent({ ca: readFileSync('/etc/ssl/private-ca.pem'), keepAlive: true });

const permit = new Permit({
  token: process.env.PERMIT_API_KEY,
  pdp: 'https://pdp.example.com',
  pdpAxiosInstance: axios.create({ httpsAgent }),
});
```

It serves `check()` and every other query to the PDP. Facts requests sent through the PDP with
`proxyFactsViaPdp` use `axiosInstance`, so set the proxy or the CA there too. An `X-Request-ID`
in its default headers is sent as is, instead of an ID for each call.

### Customizing Retry Behavior

```typescript
import { Permit, RETRYABLE_STATUS_CODES } from 'permitio';

// Retries are off by default (opt-in)
const permitDefault = new Permit({ token: 'your-api-key' });

// Enable with custom retry configuration
const permitCustom = new Permit({
  token: 'your-api-key',
  retry: {
    maxRetries: 5,
    retryDelay: 500, // Initial delay in ms
    backoffMultiplier: 2, // Exponential backoff multiplier
    maxDelay: 30000, // Maximum delay cap
  },
});

// Explicitly disable retry
const permitNoRetry = new Permit({
  token: 'your-api-key',
  retry: false,
});

// Different config for PDP vs REST API
const permitPdp = new Permit({
  token: 'your-api-key',
  retry: { maxRetries: 3 },
  pdpRetry: { maxRetries: 5 },
});

// Also retry while the PDP host name does not resolve, such as a container that is restarting
const retriedCodes = [
  'ERR_NETWORK',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
];
const permitDns = new Permit({
  token: 'your-api-key',
  pdpRetry: {
    retryCondition: (error) =>
      error.response
        ? RETRYABLE_STATUS_CODES.includes(error.response.status)
        : retriedCodes.includes(error.code ?? ''),
  },
});
```

A custom `retryCondition` receives an `IRetryConditionError`, a plain object with only what a
retry decision needs:

- `error.code`: the transport code, such as `ECONNRESET`;
- `error.response?.status`: the HTTP status; `response` is absent when no response arrived;
- `error.response?.headers['retry-after']`: the `Retry-After` header, when the response has one;
- `error.config.method`: the HTTP method, in lower case.

It is not the Axios error that 2.7.6 and 2.7.7 passed, so it holds no API key, URL or body. The
[migration guide](MIGRATION.md) shows how to change a function that read more.

With REST retries enabled, a retried PUT can replay a request the server already applied, so
`users.sync()`'s `created` flag and `roles.bulkCreateOrReplace()`'s created/updated split are
reliable only when nothing retries the PUT: neither the SDK `retry` option nor retry logic in a
supplied `axiosInstance`.

## Logging and errors

`log.level` controls the SDK's log level (default: `warn`). Set it to `debug` to include HTTP
request and response diagnostics, or `silent` to disable SDK logs. `PERMIT_LOG_LEVEL` supplies
the default when `log.level` is omitted.

Logs are JSON lines by default. Set `log.json: false` for pretty text. When `log.json` is
omitted, `PERMIT_LOG_JSON` supplies the default: `false` selects pretty text, while `true`, an
unset variable, or any other value keeps JSON lines. The variable ignores letter case and
surrounding whitespace. An explicit `log.json` setting always overrides the environment variable.
This is a breaking logging change: explicit `log.json: false` produced JSON in 2.x and selects
pretty text in 3.0. Update log parsers, or set `log.json: true` to retain JSON output.
Pretty output uses an in-process synchronous stream without worker threads. Writes run on the
calling thread, so blocked stdout can delay the application. Prefer the default JSON output for
production log collection. SDK initialization logs do not include the API key or serialized
configuration.

```typescript
import { Permit } from 'permitio';

const permit = new Permit({
  token: process.env.PERMIT_API_KEY,
  log: { level: 'debug', json: false },
});
```

With the default `throwOnError: true`, a PDP response with an unexpected status code, or a `200`
response with a body the SDK cannot read, throws `PermitPDPStatusError`, a subclass of
`PermitConnectionError`. It carries the HTTP `statusCode` and a bounded, sanitized `responseBody`.
Transport failures, such as refused connections or timeouts, throw `PermitConnectionError` with
a safe `cause` and transport `code` when available. Within one module format, match errors with
`instanceof`, not their message, and check the more specific status error first:

```typescript
import { PermitConnectionError, PermitPDPStatusError } from 'permitio';

try {
  await permit.check('user-1', 'read', 'document:one');
} catch (error) {
  if (error instanceof PermitPDPStatusError) {
    console.error('PDP HTTP status:', error.statusCode);
  } else if (error instanceof PermitConnectionError) {
    console.error('PDP connection failed');
  } else {
    throw error;
  }
}
```

The CommonJS (`require`) and ESM (`import`) entries each define their own error classes, so
`instanceof` matches only an error from the same entry. When an application and its dependencies
load both, an error thrown through one fails `instanceof` against the other's class, even though
TypeScript treats the two as one type. To match across formats, compare `error.name`: each SDK
error class sets it to its own name (`PermitError`, `PermitConnectionError`,
`PermitPDPStatusError`, `PermitApiError`, `PermitContextError` or `PermitContextChangeError`).
The name is only the most specific class, so a connection-failure check must accept both
`PermitConnectionError` and `PermitPDPStatusError`. `code` holds the Axios or transport failure
code, not the error class. The API's own code is `errorCode` on `PermitApiError`.

REST failures throw named `PermitApiError` errors.
The SDK accepts `message`, `detail` (including validation-error arrays), and text error bodies;
missing descriptions fall back to the HTTP status or transport failure. `status`, `code` and a
detached safe `cause` retain failure metadata. API-key scope failures use `PermitContextError`
with the same safe metadata. When `status` is undefined, no answer arrived, so a write may or may
not have been done.

A method that puts a key in the URL path, such as `users.get(key)`, throws an error named
`RequiredError` when the key is empty, `.` or `..`, or has a character that is refused there, such
as `/`. Its `field` names the path parameter, such as `userId`. The class is not exported, so
compare `error.name`. Pass keys as they are, not percent-encoded: the SDK encodes them. The access
request methods throw a `TypeError` instead.

`PermitApiError` also has what the API says about the failure: `errorCode` (compare it with
`ApiErrorCode`), `errorId` to quote to Permit support, `title`, `supportLink`, `additionalInfo` and,
for a request the API could not validate, `validationErrors` with the `loc`, `msg` and `type` of the
first 8 invalid fields. Each is undefined when the API did not send it, and for an HTTP 400 from
`userInvites.approve()`. Some answers have only a `detail` text: then `errorCode` is `NOT_FOUND` for
a 404 and `DUPLICATE_ENTITY` for a 409. A 404 that only says `Not Found` has no `errorCode`, because a
route that does not exist gets the same answer. When the body has no ID, `errorId` is the answer's
`X-Request-ID` header. `title`, `additionalInfo` and `validationErrors` can name objects of your
environment, so the error's JSON form and the SDK's logs leave them out. All these fields of one
error hold at most 2048 characters of text; a text that does not fit reads `[REDACTED]`.

A successful answer that is not valid JSON, such as a proxy's HTML page, also throws
`PermitApiError`, with the answer's `status` and the code `ERR_BAD_RESPONSE`. The body is not shown.
A value that your own `axiosInstance` makes from the answer, with a transform, an interceptor or a
binary `responseType`, is not checked. Text that it passes on unchanged, also with
`responseType: 'text'`, is checked.

These are deliberate 3.0 error-property changes. `PermitApiError.originalError` is a detached Axios
snapshot; `response.data` and `formattedAxiosError.error` have type `unknown` after redaction.
`PermitApiError` no longer takes a response-body type parameter; narrow the sanitized data
before use.
`request` is always undefined. Snapshots omit request bodies, parameters, socket objects, hooks,
original stacks and raw causes. `response.data` keeps only `message`, `detail`, `msg`,
`error_code`, `code` and `errors`; nested values, item counts and text lengths are bounded.
Request header values remain redacted except known protocol/SDK headers. Response header values
are redacted except content type, content length and retry timing. URLs lose their user
information, query values and fragments. Error descriptions never show a known credential: the API
key, Basic or proxy auth (including a supplied Axios instance's defaults), URL user information, a
supplied Axios instance's default query parameters, or a request or HTTP client default header other
than the protocol/SDK ones, at any length and inside longer words too. Other request values of 8 or
more characters are removed the same way; shorter ones where they stand as a whole word, so `admin`
is removed from `role admin` and `administrator` stays readable. They stay in a connection failure's
own description, such as `connect ECONNREFUSED 127.0.0.1:7766`, in the PDP address of authorization
calls, and in the three response headers that are shown. Oversized or deeply nested requests
cause descriptions to be redacted. Failures from caller adapters, interceptors and retry hooks
follow the same rules; uninspectable primitive rejections use a useful operation fallback.
Credentials and identity/permission attributes are omitted from JSON and pretty SDK logs, including
successful authorization calls.

These rules apply to `check`, `bulkCheck`, `getUserPermissions`, `checkAllTenants`,
`getAuthorizedUsers`, `getUserTenants`, and `filterObjects`.
PDP responses are validated before authorization data reaches the caller. Direct PDP responses
and OPA `result` envelopes are supported. Decisions must be literal booleans; bulk results must
contain exactly one decision for each requested position. An empty bulk request requires an empty
result. Every all-tenant entry must have `allow: true` and a tenant with a string key; a denied or
malformed entry invalidates the whole result. A legacy `result` boolean alongside `allow` is
additive metadata and does not override the decision.

Permission entries must contain string arrays when `permissions` or `roles` are supplied. Tenant
and resource details require string keys, resources also require a string type, and supplied
attributes must be objects. The SDK applies the PDP's documented defaults: missing permissions
become `[]`, missing attributes become `{}`, and nullable optional roles/tenant/resource fields are
omitted. Null permissions or attributes are invalid. Extra fields are retained. Dictionary
identifiers
such as `result`, `permissions`, and `__proto__` remain valid; a valid direct map takes precedence
over interpreting it as an OPA envelope.

These are deliberate 3.0 response contract changes: malformed responses that previously
escaped as truthy values, incomplete bulk arrays, or unchecked permission/tenant objects now fail.
`useOpa: true` is supported by `check()` only; bulk and permission calls reject it under the same
error policy instead of ignoring it. Per-call `timeout: 0` disables the timeout.

With `throwOnError: false`, failures, including an invalid resource string, return `false` for
`check`, one `false` per input for `bulkCheck`, `{}` for `getUserPermissions`, and `[]` for
`checkAllTenants`. The first three methods also accept per-call error-policy overrides;
`checkAllTenants` uses the SDK setting. The SDK logs each of these failures once, at the `error`
level.

## PDP request IDs

Each permission check or query that the SDK sends to the PDP has an `X-Request-ID` header. The SDK
generates a new UUID for each call and sends the same ID again when it retries that call. You do not
need to configure anything.

To send your own ID, set it in the default headers of a `pdpAxiosInstance`:

```typescript
import axios from 'axios';
import { Permit } from 'permitio';

const pdpAxiosInstance = axios.create({ headers: { 'X-Request-ID': 'nightly-report' } });
const permit = new Permit({ token: 'your-api-key', pdpAxiosInstance });
```

The SDK reads the default for each request, so every PDP call has that ID until you change it. If it
is blank, the SDK generates an ID as usual. Without a `pdpAxiosInstance`, the client uses the ID that
the global Axios defaults had when the client was created.

The SDK does not add an ID to `useOpa` checks, REST requests or the facts requests that
`proxyFactsViaPdp` sends to the PDP. It does not write the ID to its logs or errors.

## PDP discovery and object filtering

`getUserPermissions(user, tenants?, resources?, resourceTypes?, config?)` accepts request context
in its existing fifth argument: `{ context: { requestFlag: true }, timeout: 1000 }`. Request values
override the internal global context. A general `CheckConfig` does not accept a context option;
other methods receive context as their own argument.

`getAuthorizedUsers(action, resource, context?, config?)` queries `/authorized_users`, published
by both container and cloud PDP contracts. It returns the complete `{ resource, tenant, users }`
result, with each user's assignments retaining `user`, `tenant`, `resource`, and `role`. Legal
own dictionary keys and additive response fields are preserved. Malformed results invalidate the
whole response. A resource type or `type:key` string follows the same tenant defaults as `check`.
The container PDP names a tenant role by its key, such as `viewer`; the cloud PDP names it
`__tenant#viewer`.

`getUserTenants(user, context?, config?)` queries `/user-tenants` on the container or the cloud
PDP. It returns role-derived tenant details; membership without a relevant role does not establish
a positive result. Missing tenant attributes default to `{}`. HTTP 404, 405 or 501 raises an
actionable capability error regardless of `throwOnError`; it does not guess which PDP host is
configured.

`filterObjects(user, action, objects, context?, config?)` performs one supported bulk check and
returns the authorized original objects in input order, preserving duplicates, extra fields and
object identity. Pass a dense readonly array of resources. Only `type`, `key`, `tenant`, and
`attributes` are sent as resource fields; extra application fields remain on returned objects.
Each object's optional `context` is sent as top-level check context with precedence global,
then call, then object. A synchronous array snapshot keeps results aligned if the caller changes
the array while the request is pending. Sparse or undefined slots reject before HTTP. Empty input
returns `[]` without HTTP after validating options.

```typescript
const permissions = await permit.getUserPermissions('alice', undefined, undefined, undefined, {
  context: { requestFlag: true },
});
const authorized = await permit.getAuthorizedUsers('read', 'document:report', {
  requestFlag: true,
});
const tenants = await permit.getUserTenants('alice');
const visible = await permit.filterObjects('alice', 'read', [
  { type: 'document', key: 'report', title: 'Report', context: { requestFlag: true } },
]);
```

The new discovery and filtering methods reject `useOpa: true` regardless of the error policy,
including an empty filtering call. Operational or malformed-response failures follow normal
`throwOnError`: non-throwing mode returns `[]` for tenant discovery/filtering and a normalized empty
`{ resource, tenant, users: {} }` for authorized users. No partial authorization data is returned.
Existing permission-query and bulk OPA error policies remain unchanged. `checkAllTenants` is
retained; future deprecation planning does not remove it here. AuthZEN remains deferred.
Internal context transforms are not activated by these methods.

`checkAllTenants` needs a container PDP: the cloud PDP does not publish `/allowed/all-tenants`.
On HTTP 404, 405 or 501 its error says so; with `throwOnError: false` the call returns `[]`. On
the cloud PDP, call `getUserPermissions` without a `tenants` filter instead: it returns the
user's permissions in every tenant.

## Local role assignments

`permit.getLocalRoleAssignments(query?, config?)` reads one page of assignments cached by a
compatible container PDP. It uses `GET /local/role_assignments`; the cloud PDP does not publish
this endpoint. These key-based rows are distinct from `permit.api.roleAssignments.list` records
with control-plane IDs. The helper does not synchronize the local cache or promise freshness.

```typescript
const assignments = await permit.getLocalRoleAssignments({
  user: 'alice',
  tenant: 'east',
  resource: 'document',
  resourceInstance: 'document:report',
  page: 1,
  perPage: 30,
});
```

Optional `user`, `role`, `tenant`, `resource` and `resourceInstance` filters are strings forwarded
unchanged. `resource` selects a resource type; `resourceInstance` is its type:key identifier.
Omitted tenant leaves tenants unfiltered and does not inject `multiTenancy.defaultTenant`.
No request context, total count, control-plane IDs or envelope is added. The result is a complete
`ILocalRoleAssignment[]` page with required string `user`, `role` and `tenant`, optional
`resource_instance` and preserved additive fields, order and duplicates. Missing and explicit
null `resource_instance` values remain distinct, matching the public Python SDK compatibility.

`page` defaults to 1 and must be a positive safe integer. `perPage` defaults to the REST value 30
and must be an integer from 1 through 100. The SDK rejects invalid values instead of clamping them.
There is no automatic pagination: request subsequent pages until a page is shorter than `perPage`.
Timeout/error policy uses `CheckConfig`; a per-call timeout overrides the SDK value, and `0`
disables it. `useOpa: true` and invalid query/options always reject before HTTP with `PermitError`.
Malformed 200 pages and unavailable HTTP 404/405/501 endpoints always reject with
`PermitPDPStatusError`, even with `throwOnError: false`. Ordinary HTTP, connection and timeout
failures follow the per-call/global error policy: typed sanitized errors in throwing mode or `[]`
in non-throwing mode. A genuine empty page also returns `[]`.

## URL authorization

`permit.checkUrl(user, httpMethod, url, config?)` evaluates a full URL through the compatible
container PDP's `POST /allowed_url` endpoint and its configured URL mapping rules. It returns
only a literal boolean `allow`: `false` represents policy denial or no matching mapping.
The cloud PDP snapshot does not publish this endpoint. See the
[public URL mapping
guide](https://docs.permit.io/how-to/enforce-permissions/url-mapping/regex-url-mapping-check/)
for mapping configuration.

```typescript
import { type CheckUrlConfig } from 'permitio';

const urlOptions: CheckUrlConfig = {
  tenant: 'east',
  context: { requestFlag: true },
  timeout: 1000,
  throwOnError: true,
};
const allowed = await permit.checkUrl(
  { key: 'alice', attributes: { eligible: true } },
  'GET',
  'https://api.example.com/documents/report?version=1',
  urlOptions,
);
```

`CheckUrlConfig` adds optional `tenant` and `context` to the existing timeout/error options.
Omitted or empty tenant uses `multiTenancy.defaultTenant` when `useDefaultTenantIfEmpty` is true;
otherwise the call requires an explicit tenant. Context merges global values then per-call
values without changing either source. User, tenant and context are serialized before the
request, so later caller changes do not alter a pending request or its retries. Per-call timeout
uses milliseconds and overrides the SDK timeout; `0` disables it.

The HTTP method is a string sent unchanged; the published contract has no closed method enum.
The URL must be an absolute URI of 1..65536 Unicode characters without unescaped whitespace or
control characters, raw backslashes, or malformed percent escapes. Its original scheme, case,
percent encoding, query and fragment are sent
unchanged. The SDK imposes no HTTP(S)-only scheme restriction and does not fetch this URL;
matching and authorization remain the PDP's responsibility. Relative paths are invalid.

Invalid input, input that cannot be JSON-serialized and `useOpa: true` reject with `PermitError`
before HTTP, regardless of
`throwOnError`. A malformed decision (missing or nonboolean top-level `allow`, including an
OPA-only envelope) and unavailable HTTP `404`, `405` or `501` always reject with
`PermitPDPStatusError`. Ordinary HTTP, connection and timeout failures follow the per-call
`throwOnError` override or SDK policy: throwing mode preserves typed sanitized errors, and
non-throwing mode returns `false`.

## Read your writes through the PDP

By default, facts calls go to the Permit REST API, and the PDP gets each change a moment later. A
check sent right after a write can still see the old data. With `proxyFactsViaPdp: true`, the
`users`, `tenants`, `roleAssignments`, `resourceInstances` and `relationshipTuples` methods of
`permit.api` go to the PDP, which forwards them to the REST API. Only `listDetailed()` and
`tenants.addUser()` still go straight to the REST API. On some of the writes, the PDP also waits
until it has the change before it answers:

```typescript
import { Permit } from 'permitio';

const permit = new Permit({
  token: process.env.PERMIT_API_KEY,
  pdp: 'http://localhost:7766',
  proxyFactsViaPdp: true,
});

await permit.api.users
  .waitForSync(5, 'fail')
  .assignRole({ user: 'alice', role: 'editor', tenant: 'default' });

// true, if the editor role grants "edit" on documents
const allowed = await permit.check('alice', 'edit', { type: 'document', tenant: 'default' });
```

This needs a container PDP. The cloud PDP does not serve the facts routes: the SDK logs a warning
when you create such a client, and each call sent to the cloud PDP throws `PermitApiError` with
status 404.

The PDP waits on these writes only:

- `users.create()`, `users.update()`, `users.sync()`, `users.assignRole()` and
  `users.unassignRole()`
- `tenants.create()`
- `roleAssignments.assign()` and `roleAssignments.unassign()`
- `resourceInstances.create()` and `resourceInstances.update()`
- `relationshipTuples.create()`

A PDP older than 0.9.1 does not wait on `users.unassignRole()` or `roleAssignments.unassign()`.

Every other write returns before the PDP has the change, even after `waitForSync()`, so a check sent
right after it can still see the old data. This is true for every `delete()`, `tenants.update()`,
`tenants.deleteTenantUser()` and every bulk method. `tenants.addUser()` does not go through the
PDP, so it does not wait either.

`waitForSync(timeout, policy?)` returns a copy of the API group with these settings. Calls on the
group itself use the `factsSyncTimeout` and `factsSyncTimeoutPolicy` options. Without
`proxyFactsViaPdp`, `waitForSync()` logs a warning and changes nothing.

The timeout is in seconds:

- `0` does not wait. A successful answer does not mean that the PDP has the change.
- `waitForSync(null)` waits without a limit. Only `apiTimeout`, or a timeout on your
  `axiosInstance`, ends the call.
- `factsSyncTimeout: null`, the default, sends no timeout, so the PDP uses its own: 10 seconds,
  unless its `PDP_LOCAL_FACTS_WAIT_TIMEOUT` setting says otherwise.

The policy says what the PDP does when the time is up first. The write itself is done either way:

- `'ignore'` returns the result of the write, as if the PDP had the change. This is the PDP's
  default.
- `'fail'` answers HTTP 424, which the SDK throws as `PermitApiError` with `status` 424.

The wait covers only the PDP that received the write. With several PDPs behind one address, the next
check can reach a PDP that does not have the change yet.

## Proxy configurations

`permit.api.proxyConfigs` manages the selected environment's proxy configurations through the
control-plane API. It supports `list`, `get`, `create`, `update` and `delete`; keys or IDs identify
individual configurations. Listing returns a plain array and defaults to page 1/perPage 100.

```typescript
import { AuthMechanism, MappingRuleHttpMethod, Permit } from 'permitio';

const permit = new Permit({ token: process.env.PERMIT_API_KEY });
const created = await permit.api.proxyConfigs.create({
  key: 'payments',
  name: 'Payments',
  secret: 'example-only-credential',
  auth_mechanism: AuthMechanism.Bearer,
  mapping_rules: [
    {
      url: 'https://service.example.test/items/{id}',
      http_method: MappingRuleHttpMethod.Get,
      resource: 'document',
      action: 'read',
      priority: 0,
    },
  ],
});
const stored = await permit.api.proxyConfigs.get(created.id);
const changed = await permit.api.proxyConfigs.update(created.id, {
  secret: { 'X-Authorization': 'example-only-header' },
  auth_mechanism: AuthMechanism.Headers,
});
const page = await permit.api.proxyConfigs.list({ page: 1, perPage: 7 });
await permit.api.proxyConfigs.delete(created.id);
```

The exported `ProxyConfigCreate`, `ProxyConfigUpdate`, `ProxyConfigRead`, `ProxyConfigSecret`,
`MappingRule` and `MappingRuleUpdate` retain the published fields. `ProxyConfigSecret` accepts a
string or string-valued header dictionary. Mapping rules use the lowercase `MappingRuleHttpMethod`
enum; regex rules set `url_type: MappingRuleUrlTypeEnum.Regex`, while plain/template rules omit
`url_type`.
Updates may mark a rule with `should_delete: true`; they cannot rename the configuration key.

Results preserve the complete received configuration and any returned secret mask. Submitted
credentials are never merged into a returned result; the API decides which secret value it
returns. Write bodies and pagination are copied before asynchronous context discovery. Inputs
that cannot be JSON-serialized reject before a write. Named REST/context failures remain visible,
and REST POST/PATCH follow the existing SDK policy of no automatic retries. These operations use
the control plane even when `proxyFactsViaPdp` is enabled and have no `waitForSync` helper.

## Authorization audit logs

`permit.api.auditLogs.list` and `get` read the selected environment's authorization audit logs
through the control-plane API, including when `proxyFactsViaPdp` is enabled. List returns the full
`LimitedPaginatedResultAuditLogModel` envelope with `data`, `total_count`, `pagination_count` and
optional `page_count`. Get takes a log UUID and returns `DetailedAuditLogModel`, including its
required `raw_data`, which list rows leave out, and optional `objects`. `objects` is a legacy
field: the API no longer fills it, so its members are `null` on new logs. Successful results
preserve all received decision data, including `null` fields and nested objects.

```typescript
import { AuditLogQueryType, AuditLogSortKey, Permit } from 'permitio';

const permit = new Permit({ token: process.env.PERMIT_API_KEY });
const page = await permit.api.auditLogs.list({
  users: ['alice', 'bob'],
  resources: ['document'],
  tenant: 'east',
  action: 'read',
  decision: false,
  query: AuditLogQueryType.None,
  sortBy: AuditLogSortKey.Timestamp,
  page: 1,
  perPage: 100,
});
for (const log of page.data) {
  const detail = await permit.api.auditLogs.get(log.id);
  if ('metrics' in detail.raw_data) {
    const metrics = detail.raw_data.metrics;
  }
}
```

`IListAuditLogs` exposes pagination plus `pdpId`, `users`, `decision`, `resources`, `tenant`,
`action`, `timestampFrom`, `timestampTo`, `sortBy` and `query`. Arrays use repeated query entries,
retaining order, duplicates, commas and empty strings; empty arrays omit those entries. Options
and arrays are copied before asynchronous context discovery. Explicit false, zero and empty values
are forwarded for server validation. User filter items have a published 500-character maximum.
Numeric timestamp filters are forwarded unchanged because their units are not specified by the
published contract. Omitted sorting/query fields retain the service's timestamp/check defaults;
`AuditLogSortKey.None` and `AuditLogQueryType.None` serialize as `None` and `none`, respectively.

The SDK defaults to page 1/perPage 100; the REST omission default is 1/30 and maximum page size
is 100. Reads do not auto-paginate or promise an atomic list/detail snapshot. The exported
`AuditLogModel`, `DetailedAuditLogModel`, `AuditLogRawData`, `OPAEngineDecisionLog`,
`AVPEngineDecisionLog`, `GenericEngineDecisionLog` and `DummyEngineModel` preserve the published
read schemas, including optional engine tags and metrics that can be `null`.
Guard properties before using engine-specific fields. OPA, AVP and dummy records can carry fields
that the schema does not declare, so `raw_data.metrics` has type `any` after the guard. Named
REST/context failures reject, including unavailable records; there is no empty-page fallback. Audit
replay, deletion, Elements and `waitForSync` are outside this read API. Record availability and
retention remain service responsibilities.

## User lists

`permit.api.users.list` returns the full `PaginatedResultUserRead` envelope. Pass
`searchOperator: 'contains'`, `'startswith'` or `'endswith'` to match user keys, emails
and names. Omitting it leaves the API default of `contains`. Search, role and pagination
options can be combined; `role: ''` selects users without roles.

```typescript
const users = await permit.api.users.list({
  search: 'alice',
  searchOperator: 'startswith',
  includeResourceInstanceRoles: true,
  page: 1,
  perPage: 20,
});
console.log(users.total_count, users.data[0]?.associated_tenants);
```

`includeResourceInstanceRoles` defaults to false at the API. When true, resource roles
appear in each associated tenant's `resource_instance_roles`, with `resource`,
`resource_instance` and `role` fields. Both flag values retain the same paginated result.

## List filters

`roleAssignments.list` and `listDetailed` take one value or a list for `user`, `role` and `tenant`,
and a resource type in `resource`. The other lists have these filters:

```typescript
const assignments = await permit.api.roleAssignments.list({
  user: ['alice', 'bob'],
  resource: 'document',
});
const instances = await permit.api.resourceInstances.list({ search: ['budget', 'readme'] });
const roles = await permit.api.roles.list({ search: 'admin' });
const resources = await permit.api.resources.list({
  search: 'doc',
  includeBuiltIn: true,
  typeAttributes: { owner: 'John' },
});
const conditionSets = await permit.api.conditionSets.list({ search: 'us_' });
const members = await permit.api.tenants.listTenantUsers({
  tenantKey: 'east',
  includeResourceInstanceRoles: true,
});
```

A list matches any of its values, and an empty list does not filter. `search` finds text in names
and keys. For `resourceInstances.list` it is a list of instance keys, or parts of them, without the
resource type; `resourceInstances.listDetailed` matches whole keys only. Both also take IDs.

`typeAttributes` lists the resources whose own `type_attributes` have every value that you give, not
the `attributes` that a resource defines for its instances. A value is a string, a number or a
boolean. The API compares text, so `true` and `'true'` match the same resources. An empty object
does not filter. A value that is `undefined` or `null` throws a `TypeError` before anything is sent,
so leave out an attribute that you do not want to filter by.

With `proxyFactsViaPdp` on, a PDP older than 0.9.17 forwards only the last value of a list, so
`user: ['alice', 'bob']` lists only bob's assignments. `listDetailed` does not go through the PDP.

These name a resource instance by `type:key`, such as `document:readme`, or by its ID:
`resourceInstances.get`, `update` and `delete`, the `resourceInstance` filter of `roleAssignments`,
and the `subject` and `object` filters of `relationshipTuples`.

## Bulk roles

`permit.api.roles.bulkCreateOrReplace` creates or replaces role definitions in the selected
environment. Pass `RoleCreateBulk[]`: each definition requires a `key` and `name`. Omit `resource`
for a tenant role, or set it to the resource key for a resource role.

```typescript
import type { RoleCreateBulk, RoleCreateBulkOperationResult } from 'permitio';

const roles: RoleCreateBulk[] = [
  { key: 'reader', name: 'Reader', permissions: ['document:read'] },
  { key: 'editor', name: 'Editor', resource: 'document', permissions: ['read', 'write'] },
];
const result: RoleCreateBulkOperationResult = await permit.api.roles.bulkCreateOrReplace(roles);
console.log(result.created, result.updated);
```

Calls use `PUT /v2/schema/{proj_id}/{env_id}/bulk/roles` on `apiUrl`, including when
`proxyFactsViaPdp` is enabled. The SDK wraps the definitions in `{ operations: roles }` and returns
the complete received result, including both `created` and `updated` string arrays. Those strings
have no published UUID, ordering or input-index guarantee. The contract does not promise batch
atomicity or first-attempt classifications; existing PUT retries can replay a request. Read role
definitions through `roles.get` or `resourceRoles.get` to verify persisted outcomes. These schema
writes have no `waitForSync()` method. Context failures use `PermitContextError`; HTTP failures use
`PermitApiError`.

## Bulk tenants and resource instances

Create or delete many tenants, and create, replace or delete many resource instances, in one
request:

```typescript
await permit.api.tenants.bulkCreate([
  { key: 'east', name: 'East' },
  { key: 'west', name: 'West' },
]);
await permit.api.resourceInstances.bulkReplace([
  { resource: 'document', key: 'budget', tenant: 'east', attributes: { private: true } },
  { resource: 'document', key: 'readme', tenant: 'west' },
]);

await permit.api.resourceInstances.bulkDelete(['document:budget', 'document:readme']);
await permit.api.tenants.bulkDelete(['east', 'west']);
```

`bulkReplace` creates the instances that do not exist and replaces the attributes of those that do,
so attributes that you leave out are removed. An existing instance keeps its tenant, also when
`tenant` names another one: to move an instance, delete it and create it again.

`resourceInstances.bulkDelete` names each instance as `type:key`; `tenants.bulkDelete` takes tenant
keys or IDs. The API rejects an empty array. The response object has no specified fields.

With `proxyFactsViaPdp` on, these requests go through the PDP, which forwards them without waiting
for the change: `waitForSync()` has no effect on them, and a check sent right after one can still
see the old data.

## Users that do not exist in a bulk role assignment

`roleAssignments.bulkAssign` rejects the whole request when a user does not exist. Pass
`missingUserPolicy: 'ignore'` to skip the assignments of that user, or `'create'` to create the
user:

```typescript
const report = await permit.api.roleAssignments.bulkAssign(
  [{ user: 'new-user', role: 'viewer', tenant: 'east' }],
  { missingUserPolicy: 'create' },
);
console.log(report.assignments_created);
```

## User attribute definitions

`permit.api.userAttributes` manages the selected environment's user attribute schema through
`list`, `get`, `create`, `update` and `delete`. These definitions describe policy attributes;
individual user values are supplied through `permit.api.users`, such as `users.update`.
Calls use the dedicated `/v2/schema/{proj_id}/{env_id}/users/attributes` routes on `apiUrl`,
including when `proxyFactsViaPdp` is enabled.

```typescript
import { AttributeType } from 'permitio';

const definition = await permit.api.userAttributes.create({
  key: 'department',
  type: AttributeType.String,
  description: 'The department used by user policies.',
});
const definitions = await permit.api.userAttributes.list({ page: 1, perPage: 20 });
const stored = await permit.api.userAttributes.get(definition.id);
const updated = await permit.api.userAttributes.update(stored.key, {
  description: 'Updated policy schema description.',
});
await permit.api.users.update('user-key', { attributes: { department: 'engineering' } });
console.log(definitions.length, updated.resource_key, updated.built_in);
await permit.api.userAttributes.delete(definition.id);
```

Creation requires the schema `key` and `AttributeType`; `description` is optional. Update is a
partial schema body containing `type` and/or `description`. `get`, `update` and `delete` accept
an attribute key or UUID. Results retain the full `ResourceAttributeRead` metadata, including
resource identity, environment, timestamps and `built_in`; list returns an array, with SDK
defaults page 1 and perPage 100. This dedicated group has no resource selector or `waitForSync()`
method. Deleting a definition also removes its related data; policies then evaluate it as
`undefined`. Context failures use `PermitContextError`; HTTP failures use `PermitApiError`.

## API keys

`permit.api.apiKeys` exposes `list`, `get`, `create`, `delete`, `rotate` and `getScope` through
the control-plane `/v2/api-key` routes on `apiUrl`, including with `proxyFactsViaPdp` enabled.
Server authorization governs access. These methods do not initialize or require selected API
context, inject scope into creation bodies, or provide a facts synchronization helper.

```typescript
import { APIKeyOwnerType, MemberAccessLevel, MemberAccessObj } from 'permitio';

const scope = await permit.api.apiKeys.getScope();
const page = await permit.api.apiKeys.list({
  objectType: MemberAccessObj.Project,
  projId: 'project-key-or-uuid',
  page: 1,
  perPage: 20,
});
const disposable = await permit.api.apiKeys.create({
  organization_id: scope.organization_id,
  object_type: MemberAccessObj.Org,
  access_level: MemberAccessLevel.Read,
  owner_type: APIKeyOwnerType.Member,
  name: 'Disposable key',
});
const stored = await permit.api.apiKeys.get(disposable.id);
const rotated = await permit.api.apiKeys.rotate(disposable.id);
// Store returned secrets securely when present; do not log them.
console.log(page.total_count, stored.organization_id, rotated.id);
await permit.api.apiKeys.delete(rotated.id);
```

Creation uses the complete `APIKeyCreate` body: `organization_id` is required; project and
environment IDs, record scope, access level, owner type and name are optional. The SDK forwards
these values without replacing them from selected context. List accepts only `objectType`,
`projId`, `page` and `perPage`; its defaults are 1/100, while REST defaults are 1/30 with a
maximum page size of 100. It returns the complete `PaginatedResultAPIKeyRead` envelope,
including required `total_count` and optional `page_count`, without automatic pagination.

Record operations accept API-key IDs, not names or credential strings; rotation's published ID
is a UUID. `APIKeyRead` retains all received metadata and its optional nullable `secret`.
A successful response may omit the secret or return null; the SDK does not recover it from
earlier inputs or responses.
`getScope()` returns `APIKeyScopeRead` directly without initializing or changing selected API
context. Optional record IDs, name, last-use time and nested metadata fields also allow null.
The organization ID is required; project/environment IDs may be omitted or null.
Use a null-and-undefined guard before treating those optional IDs as strings.

Rotation sends a bodyless POST to `/v2/api-key/{api_key_id}/rotate-secret`. The SDK does not
retry create or rotation POSTs, or replace the client's configured credential. Preserve the
received result without assuming its ID stays unchanged. API failures always reject with
`PermitApiError`; the authorization-check fallback setting does not suppress management errors.
Existing `permit.api.environments.getApiKey` remains the separate environment-key helper.

## Organizations and members

`permit.api.organizations` lists, gets and creates organizations. `permit.api.members` reads the
members of an organization, who sign in to the Permit dashboard, and their grants. The users of your
application are in `permit.api.users`.

The client's `token` can be an API key or the access token of a signed-in member. Most other
`permit.api` groups first look up the scope of an API key, which fails for a member's token unless
you seed [`apiContext`](#constructor-configuration). A backend that signs members in can create a
client for each one. Check first that the member has a token: if `token` is undefined, the client
uses `PERMIT_API_KEY` instead, and the calls get the access of that key.

```typescript
import { Permit } from 'permitio';

async function readAccess(memberAccessToken: string) {
  const { members, organizations } = new Permit({ token: memberAccessToken }).api;
  const { grants } = await members.getAuthenticated();
  for (const grant of grants) {
    console.log(grant.organization_id, grant.object_type, grant.access_level);
  }
  return organizations.list({ search: 'acme', page: 1, perPage: 20 });
}
```

`members.getAuthenticated` needs a member's token; the API answers 403 to an API key. Its grants
cover all the member's organizations, by ID. `organizations.get` takes an ID or a key, and answers
404 for an organization that is being deleted, or where the member has only `no_access` grants.

`members.list` lists the members of one organization: the API key's or, with a member's token, one
that the API chooses. The `organization_id` of the grants says which; a member without an
organization gets only themself, without grants. To list a given organization, use an API key of it.
Without admin access to it, or to the project or environment in the filter, the API answers 403.

A member whose grants all have `no_access` is listed too, but has no access. The list also includes
invited people who have never signed in to Permit: their `identities` is empty, and their `invite`
can be null. The `invite` of a member who was invited has an `invite_code`. Treat it as a secret: do
not log it or show it to other users. The `projId` and `envId` filters take UUIDs, not keys, and
also match grants on the organization or, for `envId`, on the project. The API currently returns
every match in each answer, whatever page you request, so do not request pages until one is empty.

`organizations.create` needs a `key` and a `name`:

```typescript
const organization = await permit.api.organizations.create({ key: 'acme', name: 'Acme' });
if (organization.api_key_secret) {
  // The secret of the organization's API key. Store it securely, and do not log it.
}
```

A member can access the organization they create with the same token, and `api_key_secret` is null.
An API key cannot access the one it creates, so the result has the secret of a new API key that can.
An API key also needs a permission to create organizations, which Permit adds on request; without it
the API answers 403. The SDK does not retry the request, log the secret or put it in an error.

The API answers 409 when another organization has the `key`. Do not rely on that to notice a `key`
that you already used: if your users choose the `key`, keep track of yours and refuse to use one
twice.

## User invites

`permit.api.userInvites` manages API-key facts invites through `create`, `list`, `get`,
`update`, `delete` and `approve`. Calls use the selected environment on `apiUrl`, including
when `proxyFactsViaPdp` is enabled. These methods store and approve facts; they do not send
invitation mail and have no `waitForSync()` method or PDP synchronization guarantee.

```typescript
const role = await permit.api.roles.get('viewer');
const tenant = await permit.api.tenants.get('east');
const invite = await permit.api.userInvites.create({
  key: null,
  status: 'pending',
  email: 'invitee@example.com',
  first_name: null,
  last_name: null,
  role_id: role.id,
  tenant_id: tenant.id,
  resource_instance_id: null,
});
const page = await permit.api.userInvites.list({ tenant: tenant.key, page: 1, perPage: 20 });
const user = await permit.api.userInvites.approve(invite.id, {
  email: invite.email,
  key: 'approved-user',
  attributes: null,
});
console.log(page.total_count, user.key);
```

Creation and update require every editable field, including the four nullable fields shown
above. `update` requires this full body despite using PATCH. Use internal UUIDs for `role_id`,
`tenant_id` and a non-null `resource_instance_id`; null selects a tenant role invite. Setting
`status` alone does not grant membership or roles. `get`, `update`, `delete` and `approve` use
the invite's internal ID, without user-key lookup.

`list` accepts role and tenant keys or IDs, text `search`, `page` and `perPage`. It returns the
complete `PaginatedResultElementsUserInviteRead` page, preserving nullable fields and counts.
`page_count`, when present, is the number of pages at the requested `perPage`. The SDK's list
defaults are page 1 and perPage 100. `UserInviteStatus` exposes the `pending` and `approved` values.

Approval requires the matching email, final user key and nullable `attributes`. It creates or
reuses the user, adds tenant membership and grants the invite's role. It returns
`UserInviteApprovalRead`, whose optional names and attributes can be null. An optional attribute
type argument is a caller assertion of the response shape, without validation or write inference;
approval does not guarantee replacing an existing user's profile attributes. HTTP 400 approval
refusals retain safe status, transport code and route details with generic guidance; they omit the
server's text and response body.
Other failures use the existing API diagnostics. Deleting an invite resolves to undefined and
does not revoke membership or roles created by approval.

## Access requests (early access)

`permit.api.accessRequests` files and reviews access requests: a user asks for a role, and a
reviewer approves the request, which assigns the role, or denies it. Early access: the API may
change, and these methods and types with it, also in a minor release. These calls need only the API
key; to act with the Elements login of a user, see the next section.

Each request is filed through a Permit Elements element. Every call acts as one user in one tenant,
which its first argument names, with the element, by key or ID:

```typescript
const { accessRequests } = permit.api;
const element = { elementsConfig: 'approvals', tenant: 'acme' };

const filed = await accessRequests.create(
  { ...element, user: 'alice' },
  { access_request_details: { tenant: 'acme', role: 'auditor' }, reason: 'Audit' },
);

// bob reviews in the same tenant; approving assigns alice the auditor role there.
await accessRequests.approve({ ...element, user: 'bob' }, filed.id, {
  reviewer_comment: 'Welcome',
});
```

| Method                                     | `user` is                                                                         |
| ------------------------------------------ | --------------------------------------------------------------------------------- |
| `create(scope, accessRequest)`             | the one who asks for the role                                                     |
| `cancel(scope, accessRequestId)`           | the one who filed the request, if their permission level in the element is 1 or 2 |
| `list(scope, params?)`                     | the one who looks at the requests                                                 |
| `get(scope, accessRequestId)`              | one who may review the request                                                    |
| `approve(scope, accessRequestId, review?)` | the reviewer, who cannot be the one who filed it                                  |
| `deny(scope, accessRequestId, review?)`    | the reviewer, who cannot be the one who filed it                                  |

- The API decides what a call may do from the roles the user has in the tenant and the permission
  levels the element gives those roles, as the element's own interface does.
- `list` takes the filters `status`, `role`, `resource` and `resourceInstance`, and returns the
  complete page with `total_count`. The defaults are page 1 and perPage 100. `resourceInstance` is
  the key of the instance alone, such as `readme`, or its ID; an element of resource instances
  requires it.
- To show the requests of one tenant, filter the list on `access_request_details.tenant`, which is
  the ID of the tenant.
- The API finds an access request by its `id` only.
- `approve` grants the role that the request asks for. To grant another one, first change the
  request with `permit.elements.accessRequests.updateReviewer`, which takes the reviewer's Elements
  login.
- `elementsConfig`, `tenant` and the request ID each take only letters, digits and `|@+-._`, and
  `user` takes any character but `/`. None of them can be empty, `.` or `..`. Another value throws a
  `TypeError` before anything is sent.
- The calls need an environment-level API key, or a broader key with a selected environment. They go
  to the Permit REST API, also with `proxyFactsViaPdp` on, and have no `waitForSync()` method.
- With `retry` on, the SDK can repeat `approve`, `deny` and `cancel`, which are PUT requests. When
  the first answer is lost, the repeated call throws a 403 for a change that was made.

## Access requests and operation approvals as an Elements login (early access)

`permit.elements.accessRequests` and `permit.elements.operationApprovals` act as a user who is
logged in to Permit Elements, as the element's own interface does. Early access: the API may change,
and these methods and types with it, also in a minor release.

| You have                                | Use                                                                          |
| --------------------------------------- | ---------------------------------------------------------------------------- |
| only the API key, on your server        | `permit.api.accessRequests`, where each call names the user and the tenant   |
| the Elements login of the user          | `permit.elements.accessRequests`, where the login says who the user is       |
| an operation approval to file or review | `permit.elements.operationApprovals`; the API has no version without a login |

`loginAs()` returns the user's token. The API answers a refused login without one:

```typescript
const login = await permit.elements.loginAs({ userId: 'alice', tenantId: 'acme' });
if (!login.element_bearer_token) throw new Error(`Login refused: ${login.error}`);
const elementsToken = login.element_bearer_token;

const { accessRequests, operationApprovals } = permit.elements;

// alice asks for the auditor role in the tenant of the login.
await accessRequests.create(
  { elementsConfig: 'approvals', elementsToken },
  { access_request_details: { tenant: 'acme', role: 'auditor' }, reason: 'Audit' },
);

// alice asks to perform an operation on one document.
await operationApprovals.create(
  { elementsConfig: 'operations', elementsToken },
  {
    access_request_details: { tenant: 'acme', resource: 'document', resource_instance: 'readme' },
    reason: 'Publish the release notes',
  },
);
```

Both groups have `list`, `get`, `create`, `updateReviewer`, `approve`, `deny` and `cancel`. The first
argument of each names the element and the login.

- The user's token is required, and goes in place of the API key. A missing or empty token throws a
  `TypeError` before anything is sent; the SDK never uses the API key instead. It also leaves out
  the default headers and `auth` of your `axiosInstance` that hold the API key, each time that
  instance sends the request. It does not check default `params`, or what a custom adapter adds.
- The token is a credential. The SDK does not keep it, and shows `[REDACTED]` in its place in logs
  and errors. Keep it, and the answer of `loginAs()`, out of your own logs.
- The API key only looks up the environment, which must be the one of the login: use an
  environment-level key, or select the environment of a broader key.
- `accessRequests.list` takes filters, such as `tenant` to show the requests of one tenant.
- `operationApprovals.list` returns the approvals that the user may review. Page through its
  `total_count`: any page can hold fewer approvals than `perPage`, or none.
- `updateReviewer` changes a pending request as its reviewer, and leaves it pending: the role of an
  access request, or the `reviewer_comment` of either kind. A comment that is left out is removed.
- Approving an operation approval assigns the requester the approved role of the resource, on that
  resource instance.
- With `retry` on, the SDK can repeat `approve`, `deny` and `cancel`, as in the section above.

## Tenant lists and totals

`permit.api.tenants.list()` returns a tenant array. Pass `includeTotalCount: true` to keep the
complete API page, including `data`, `total_count` and optional `page_count`. False or omitted
flags preserve the array result. Search, page and perPage are forwarded; pagination defaults to
page 1 and perPage 100, rather than the API's own default of 30.

```typescript
interface TenantAttributes {
  region: string;
}

const tenants = await permit.api.tenants.list<TenantAttributes>();
const page = await permit.api.tenants.list<TenantAttributes>({
  includeTotalCount: true,
  search: 'east',
  page: 1,
  perPage: 20,
});
console.log(tenants[0]?.attributes?.region, page.total_count, page.data);
```

A dynamic or optional boolean flag produces a union of the array and page types; narrow with
`Array.isArray(result)` before reading page metadata. The attribute type is optional and remains
a caller assertion of server data. `waitForSync()` clones support the same flag and types.

## Null values in results

The API returns `null` in many optional fields that have no value, and the result types say where.
Compare with `== null`, which is true for both `null` and `undefined`:

```typescript
const role = await permit.api.roles.get('editor');
const label = role.description == null ? role.name : role.description;

const alice = await permit.api.users.get('alice');
const allowed = await permit.check(alice, 'read', 'document');
console.log(label, allowed);
```

You can pass a user from the API to `permit.check()` and the other checks. The SDK leaves a `null`
`email` or `attributes` out of the request.

## Attribute types

User, tenant and resource-instance reads accept an optional per-call attribute type. The default
is `object`, and `attributes` remains optional and can be `null`. This type describes the server
data you expect; it does not validate responses or infer attributes from write requests.

```typescript
interface UserAttributes {
  department: string;
  note: string | null;
}

const user = await permit.api.users.get<UserAttributes>('alice');
const users = await permit.api.users.list<UserAttributes>({ search: 'alice' });
const synced = await permit.api.users.sync<UserAttributes>({ key: 'alice' });
console.log(user.attributes?.department, users.data[0]?.attributes?.note, synced.created);
```

The type also flows through `getByKey`, `getById`, `create`, `update` and `waitForSync()` clones.
Tenant `list`/read/create/update methods select tenant attributes; `addUser` and `listTenantUsers`
select user attributes. Resource-instance `list`, `listDetailed` and read/create/update methods
select instance attributes. Lists keep their existing array or paginated envelope, and sync keeps
its `{ user, created }` result. `ResourceRead` describes resource schema definitions and has no
attribute-data type parameter. Role assignment and other nested partial models are unchanged.

## Groups

`permit.api.groups` supports ten GA operations: `create`, `delete`, `list`, `get`, `assignUser`,
`removeUser`, `assignRole`, `removeRole`, `assignGroup`, and `removeGroup`. `list` and `get` use
the direct Groups endpoints. Pass a qualified resource:instance key (such as `team:support`) or an
internal group instance ID to identify a group.

Create and assignment calls return `GroupRead`, which contains the group and membership fields.
Direct reads return `GroupReadSchema`, which also contains `id`. `list` always returns the full
`PaginatedResultGroupReadSchema` envelope: `data`, `total_count`, and optional `page_count`.
It accepts `tenant`, `resource`, `search`, `page`, and `perPage`; pagination defaults to page 1
with 100 rows per page.

```typescript
// The group resource type, user, tenant, target resource instance, and role already exist.
const groupKey = 'team:support';
await permit.api.groups.create({
  group_resource_type_key: 'team',
  group_instance_key: 'support',
  group_tenant: 'east',
});
await permit.api.groups.assignUser(groupKey, 'alice', { tenant: 'east' });

const grant = {
  role: 'reader',
  resource: 'document',
  resource_instance: 'quarterly-report',
  tenant: 'east',
};
await permit.api.groups.assignRole(groupKey, grant);
const page = await permit.api.groups.list({ tenant: 'east', page: 1, perPage: 20 });
console.log(page.data, page.total_count);

await permit.api.groups.removeRole(groupKey, grant);
await permit.api.groups.removeUser(groupKey, 'alice', { tenant: 'east' });
await permit.api.groups.delete(groupKey);
```

Group role grants apply through ReBAC relationships and role derivation. Members inherit the
granted resource role; revoking the grant or removing membership removes that inheritance after
policy and facts synchronization. Both adding and removing a user require the tenant JSON body.
Role assignment and removal require `role`, `resource`, `resource_instance`, and `tenant`.

`assignGroup` makes the members of one group members of another, and `removeGroup` undoes it:

```typescript
// The members of team:leads also get the roles granted to team:support.
await permit.api.groups.assignGroup('team:leads', { group_instance_key: 'support' });
await permit.api.groups.removeGroup('team:leads', { group_instance_key: 'support' });
```

It works in that direction only: the members of `support` get nothing from `leads`. Both groups
must have the same resource type. The second argument names its group by instance key alone or by
instance ID, not by the qualified `team:support` form.

## Tenant membership, detailed lists, and PDP refresh

`permit.api.tenants.addUser(tenantKeyOrId, userData)` creates a new user and associates it
with an existing tenant. Pass `UserCreate` data with a `key`; no role assignment is required.
The backend rejects an already-existing user. This method always uses the control-plane API,
even with `proxyFactsViaPdp` or `waitForSync`; its response does not guarantee PDP synchronization.

```typescript
await permit.api.tenants.addUser('east', { key: 'new-user' });
const tuples = await permit.api.relationshipTuples.listDetailed({ tenant: 'east' });
const instances = await permit.api.resourceInstances.listDetailed({
  tenant: 'east',
  resource: 'document',
  search: ['report'],
  page: 1,
  perPage: 20,
});
const assignments = await permit.api.roleAssignments.listDetailed({ user: 'new-user' });
console.log(tuples.data, instances.total_count, assignments.page_count);

const refresh = await permit.api.pdps.refresh({ reason: 'Reload external data' });
console.log(refresh.update_id, refresh.pdp_ids);
```

Each `listDetailed` uses the dedicated control-plane `/detailed` endpoint, even when facts
proxying or `waitForSync` is enabled, and returns its full paginated
envelope, including nested details, `total_count`, and optional `page_count`. Pagination defaults
to page 1 with 100 rows. Relationship filters accept `tenant`, `subject`, `relation`, `object`,
`objectType`, and `subjectType`. Instance filters accept `tenant`, `resource`, and `search`, a list
of exact instance keys or IDs (at most 100 per request). Assignment filters accept `user`,
`role`, `tenant`, `resource`, and `resourceInstance`; the first three take one value or a list.
Dedicated detailed lists have no `detailed` or `includeTotalCount` switches. The existing
`roleAssignments.list` retains its query behavior; dynamic flags return the corresponding
array/envelope and base/detailed type unions.

`permit.api.pdps.refresh` requests a data refresh for all PDP configurations in the selected
environment through the control plane. It requires an API key with update access to those
configurations and accepts an optional `reason`. The returned update ID and PDP IDs acknowledge
the request; they do not signal completion. Environment refresh does not accept a shard.

`permit.api.pdps.refreshPdp` requests the same refresh for one PDP configuration, by its ID.
`permit.api.environments.getStats` returns the PDP configurations of an environment:

```typescript
const { pdp_configs: pdps } = await permit.api.environments.getStats('my-project', 'production');
for (const { id } of pdps) {
  await permit.api.pdps.refreshPdp(id, { reason: 'Reload external data' });
}
```

It accepts an optional `reason`, and a `shardId` to refresh one shard of a sharded PDP. All six
methods require a selected environment and an environment-level API key or broader access.

## Documentation

[Read the documentation at Permit.io
website](https://docs.permit.io/sdk/nodejs/quickstart-nodejs#add-the-sdk-to-your-js-code)

## API Reference

The [API reference](https://permitio.github.io/permit-node/classes/Permit.html) is hosted on
GitHub Pages, which currently serves the committed `docs/` directory (the legacy `main:/docs`
source). To preview the reference without changing `docs/`, build it into an untracked directory
and open its `index.html`:

```sh
pnpm run docs -- --out .test-results/reference
```

Building does not publish it. `pnpm run docs` without `--out` regenerates the tracked `docs/`
directory, so run it only together with the TSDoc or API changes it reflects.

Grouped interfaces and the named input/result/error contracts used by public methods are imported
from `permitio`. This includes `IRelationshipTuplesApi`, `IResourceInstancesApi`,
`IResourceRelationsApi` and `IResourceRolesApi`. The reference links these interfaces from
`IPermitApi` and its navigation. Generated-only internal files are not a supported deep-import API.

## Background environment copies

`permit.api.environments.copyAsync` submits a copy in the same project and returns the complete
received task response. Pass the source project and source environment explicitly; `target_env`
selects the destination. The existing `copy` method retains its synchronous environment response.

```typescript
const task = await permit.api.environments.copyAsync(
  'project',
  'source',
  {
    target_env: { new: { key: 'staging', name: 'Staging' } },
    conflict_strategy: 'fail',
    scope: { resources: { include: ['document'] } },
  },
  0,
);

const current = await permit.api.environments.getCopyResult('project', 'source', task.task_id, 0.5);
if (current.status === 'success' && current.result) {
  console.log(current.result.id, current.result.key);
} else if (current.status === 'failure' && current.error) {
  console.log(current.error.error_code);
}
```

Both methods return once and preserve `task_id`, `status`, optional nullable `result` and `error`,
and any additional response fields. Status is `processing`, `success`, `failure` or `cancelled`;
a failure or cancelled task response is data, while HTTP and transport failures throw named SDK
errors. A fast task may already be complete in the submission response. The SDK does not poll,
replay submission or cancel the task. Keep the acknowledged task ID to request another result.
Compare `error.error_code` with the exported `ApiErrorCode` values, and keep a default branch: the
API can return a code that this SDK version does not list.

The optional `wait` is a finite server wait in seconds from 0 through 60, including fractions.
Omitting it omits the query parameter; explicit zero is forwarded. Keep it shorter than
`apiTimeout`, which is in milliseconds and ends the request when it runs out first. The constructor
`timeout` option (`IPermitOptions.timeout`) configures PDP/OPA requests.
Expiration of a wait or caller transport timeout does not cancel an accepted background task.
Submission requires a project or organization API key in the SDK preflight. Result reads use the
existing environment-read preflight; the server still determines permission for either request.

The [public background-task guide](https://docs.permit.io/api/background-tasks/) describes the
wait and task responses.

The public copy contract describes destination, conflict strategy and scope filters.
