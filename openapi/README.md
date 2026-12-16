# Reviewed OpenAPI generation

`permit-api.json` preserves the exact bytes of the public OpenAPI 3.1.0 document captured on
2026-12-16 from <https://api.permit.io/v2/openapi.json>. `provenance.json` records its SHA-256,
164 paths, 264 operations and 333 schemas. Regeneration reads this committed snapshot; it does
not fetch a moving API definition. The generated API's `info.version` remains the backend's
`2.0.0`; that value is separate from the OpenAPI document version `3.1.0`.

Use the locked Node/pnpm toolchain and Java 17:

```sh
pnpm generate-openapi-client
pnpm check:openapi
pnpm check:codegen
pnpm verify
```

`generator.json` is the single configuration for production generation and the historical
fixture guard. `openapitools.json` pins generator 7.25.0. Both commands verify its recorded JAR
SHA-256 before invoking the generator. If the archive is missing, they download that exact version
from Maven Central and verify its bytes before caching or execution. The verified archive is cached at
`node_modules/.cache/openapi-generator/7.25.0.jar` and invoked directly with
`JAVA_HOME/bin/java` when `JAVA_HOME` is set or `java` from `PATH` otherwise. The scripts do
not check the Java version; CI pins Java 17 and its `check:openapi` run rejects committed output
that differs from its own generation. Both commands validate the prepared schema; neither skips
validation.
The normalizer applies strict compiler-compatible imports and annotations before Oxfmt. Generation
checks all model shapes and the TypeScript 7 SDK build before replacing the previous generated tree.
A failure leaves the previous tree intact. Only generated TypeScript files are installed, so stale
models and APIs are removed. Temporary files are cleaned up even when generation fails.

`check:openapi` generates twice into independent directories, applies the same normalization and
formatting, and compares every TypeScript filename and byte, then compares the result with
`src/openapi`. CI runs this exact command alongside the historical fixture guard. Unit tests
exercise missing output, process errors, unexpected diagnostics, schema drift, degraded unions,
empty interfaces and tuple widening. Strict consumer tests protect role inheritance, required
tenant fields and representative request/response types.

## Reviewed corrections

`scripts/openapi-source.mjs` applies the following changes to an in-memory copy. Each correction
checks the original text or shape and fails if the upstream schema changes; unrelated duplicate
tags, unknown primitive types and unresolved references fail validation. [PER-16342] tracks the
backend schema fix for each row.

| Source pointer                                                                                                                                                     | Correction and basis                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `/tags`                                                                                                                                                            | Remove the second identical `Bulk Operations` tag. OpenAPI requires unique tag names.                         |
| `data_generator_lib__schemas__schema_opal_data__DerivationSettings.superseded_by_direct_role`                                                                      | Split two sentences that run together.                                                                        |
| `ElementsUserInviteApprove.email`                                                                                                                                  | Fix the grammar of the description.                                                                           |
| `GroupAssignment.group_instance_key`                                                                                                                               | Name the form that the operation takes: the instance key alone, or the ID.                                    |
| `group_instance_key` of `GroupCreate` and `GroupReadSchema`                                                                                                        | Remove a repeated word.                                                                                       |
| `data` of `PaginatedResult_RelationshipTupleDetailedRead_` and `PaginatedResult_ResourceInstanceDetailedRead_`                                                     | Name the detailed records correctly.                                                                          |
| `TenantBlockRead.attributes`                                                                                                                                       | Fix a typo.                                                                                                   |
| `RelationBlockRead.resource_id`                                                                                                                                    | Say that the ID belongs to the related resource, which is what the backend returns.                           |
| `raw_data` and `created_at` of `AuditLogModel`, `DetailedAuditLogModel.created_at`, `PDPConfigRead.opal_server_access_token` and `RelationBlockRead.relation_name` | Remove the field. The document marks it `hidden_from_schema` and the backend excludes it from every response. |

The document states which fields can be `null`, and no correction adds or removes `null`.

Preparation also renames seven models that the package root exports, because their source names are
too general or too long there. The generator names a model after its schema key, or after the title
of an inline union. Every later generation keeps the new names. A rename fails if the document no
longer has the source name or already uses the new one.

| Source schema                                                                               | Model name               |
| ------------------------------------------------------------------------------------------- | ------------------------ |
| `Engine`                                                                                    | `AuditLogEngine`         |
| `ErrorCode`                                                                                 | `ApiErrorCode`           |
| `Methods`                                                                                   | `MappingRuleHttpMethod`  |
| `Permission`                                                                                | `OrgMemberGrant`         |
| `permit_backend__schemas__schema_derived_role_rule__DerivationSettings`                     | `RoleDerivationSettings` |
| `raw_data` of `DetailedAuditLogModel`, titled `Raw Data`                                    | `AuditLogRawData`        |
| `secret` of `ProxyConfigCreate`, `ProxyConfigRead` and `ProxyConfigUpdate`, titled `Secret` | `ProxyConfigSecret`      |

`elements-login.json` supplements only the existing `POST /v2/auth/elements_login_as` wrapper route
and its two request/response models. The contract was verified against the backend models on
2026-12-15; its date and hash are recorded separately. This route is absent from the public
document but is still used by `permit.elements.loginAs()`. Preparation fails if the route becomes
published, so the exception must then be reviewed and removed. Other routes omitted by the public
snapshot are accounted for in [migration notes](MIGRATION.md), without retaining obsolete generated
files.

## Generator adaptations and unresolved source contracts

Three valid forms in the document make the pinned generator emit a wrong type or request.
Preparation rewrites them wherever they occur, without changing the values they describe:

| Source form                                         | Generator output without the change        | Change                                                                                    | Used by                                                                                                |
| --------------------------------------------------- | ------------------------------------------ | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `patternProperties` without `additionalProperties`  | A plain `object`, without the value type   | Repeat the value schema in `additionalProperties`; fail if there is more than one pattern | `ResourceRead.roles`; `roles` and `relations` of `ResourceCreate`, `ResourceUpdate`, `ResourceReplace` |
| `anyOf` with an unconstrained `{}` branch           | `null`, which rejects every other value    | Remove the `anyOf`, which accepts every value anyway                                      | `JSONPatchAction.value`                                                                                |
| Query parameter that is either a UUID or any string | A request with one parameter per character | Remove the UUID branch, which the string branch already accepts                           | `search` of `GET /v2/orgs`                                                                             |

A test compares the prepared document with the snapshot and fails on any difference that this guide
does not list. Five engine models in the audit log accept properties that the document does not
declare, so their types have an index signature. The shape guard allows it on those five only.

The small `model.mustache` override adds dispatch to `modelAnyOf.mustache`, which emits TypeScript
unions. The rest of the template comes from generator 7.25.0. Without this change, array-or-page
responses lose their array branch and the proxy secret becomes an empty interface. The shape guard
compares every multi-branch union this template emits, including the public `AuditLogRawData` audit
payloads, with its reviewed branches. A checked post-generation repair restores `CallbacksInner`
to `string | [string, OPALHttpFetcherConfig]`; the generator otherwise widens the tuple to
`Array<any>`. Both defects have negative regressions.
A second checked repair preserves the SDK's explicit API/PDP base-path precedence over an injected
Axios instance's default `baseURL`. The new upstream helper would otherwise send requests to the
instance default. Actual-request tests cover scope discovery, REST facts and proxied facts routing.
The Axios request helper retains `ReturnType<typeof globalAxios.request<T, R>>`, removing the
upstream generic Promise assertion so declarations preserve Axios's actual response type.
A third checked repair routes every path parameter through `encodePathSegment` in `common.ts`,
which throws `RequiredError` before any request for a key that cannot stay one path segment. The
generated path builder parses its path with `new URL()`, which drops a `..` segment, so
`deleteEnvironment` with an `envId` of `..` would send `DELETE /v2/projects/{proj_id}/`, the
project's route. An empty key reaches the collection's route, and the API decodes `%2F` before it
routes. The helper also refuses `?`, `#`, `%`, `\` and control characters, which no key pattern in
the schema allows. A `userId` is the exception: `RoleAssignmentCreate.user` has no pattern, and
`missing_user_policy=create` creates a user with that key. `%3A` and one final newline stay
allowed, because calls with them work. The repair fails when a path parameter loses its encoding
or its required-argument check, or when the helpers or imports change.

The checked `typeMappings` setting maps the generator's `set` representation to `Array`.
`MonthlyUsage.monthly_tenants` is a JSON array; Axios does not construct a JavaScript `Set`.
The prepared source keeps the captured UUID item schema, `uniqueItems: true` and empty default.
The compiler shape guard rejects a regenerated `Set<string>` declaration. This generated model
is shipped as a declaration; it is not a supported root export or high-level organizations API.

The pinned generator flattens description newlines. A checked output repair restores the five
long corrected property comments before formatting and type checks. It requires one exact
generated occurrence for each property and leaves other comments and schema metadata unchanged.

The only accepted generator diagnostics are its OpenAPI 3.1 beta notice, the known tuple-name
warning, and its safe `Object` to `ModelObject` rename. Each has a specific comment in the runner;
all other warnings and every error fail generation. Completion metadata, syntax checks, model
shape checks and strict compilation still apply to the whole output.

Nine bulk-result schemas are empty source objects: create/delete relationship tuples, resource
instances and tenants, plus create/delete/replace users. They remain unspecified objects in the
generated API. The affected high-level user and tuple bulk methods return `Promise<object>`;
they no longer claim that the request payload is the response. No success counts or result fields
are invented. Backend result-schema completion remains outstanding.

The source explicitly permits unconstrained audit data, nested dictionaries and the untyped array
branch of `DataSourceEntryWithPollingInterval.data`. The guard allows only those reviewed fields
and that exact union. It rejects whole-model `any` degradation and empty interfaces.

The generated surface includes the published Groups, tenant-membership and PDP refresh routes.
Groups includes four routes tagged EAP and two deprecated routes; their source annotations are
preserved. This rebaseline does not add high-level wrappers for those features.

## Refreshing the snapshot

Save a new public response to a temporary file and review its paths, schema changes and wire
contracts before replacing `permit-api.json`. Update the capture date, hash and inventory in
`provenance.json`, then review whether each exact correction and the Elements supplement is still
needed. Run regeneration, the two-generation comparison, the historical fixture guard and
`pnpm verify`. Review generated additions/removals and update the migration inventory. Do not
update expectations merely to accept a degraded type.

[PER-16342]: https://linear.app/permit/issue/PER-16342
