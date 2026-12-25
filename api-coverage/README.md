# API contract evidence

`pnpm check:api-contracts` checks the reviewed local operation inventory and declared shapes.
`pnpm check:api-drift` additionally fetches the public control-plane and cloud-PDP OpenAPI
**documentation** and compares it with the committed snapshots. Neither command calls API
operations, creates fixtures, or measures real-backend behavior. Reports are written to ignored
`coverage/api-contracts/report.json` and `report.md`; use `--output DIRECTORY` with the script to
save them elsewhere.

## Status and scope

The report deliberately has separate results:

| Result                           | Meaning                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------- |
| Local integrity PASS             | Current extraction, source provenance and reviewed decisions are consistent. |
| Coverage DECISIONS_ACCOUNTED_FOR | Every `add` or `retain` operation has a public SDK method; otherwise GAPS.   |
| Shared target UNAVAILABLE        | PER-16345 has not published an adopted machine-readable cross-SDK target.    |
| Backend NOT_MEASURED             | This command performs no real-backend tests.                                 |
| Latest container NOT_MEASURED    | The retained container schema comes from the pinned image only.              |
| Future PDP NOT_ADOPTED           | No approved future-PDP contract snapshot is adopted yet; PER-20914 owns it.  |

Exit **0** means local integrity, not complete coverage or parity. Exit **1** means changed
contracts, new/unexplained operations or stale decisions. Exit **2** means incomplete or invalid
input: missing files, unsupported referenced Path Items, invalid supported structures, empty
inventories, unresolved references or a failed source fetch. Structural checks cover the operation,
response, parameter, server and local-reference forms this inventory consumes; they are not an
exhaustive OpenAPI specification validator. A network error cannot produce a clean drift result.

The reviewed denominator is 264 control-plane operations, 34 pinned-container PDP
operations and 11 cloud-PDP operations. Every published operation remains visible, including
GA, EAP, deprecated, generated-only and excluded operations. There is no coverage percentage
that silently removes exclusions from the denominator.

`decisions.json` contains exact **Node-local** decisions and reasons, with issue ownership and
source links. Its prose sources are [PER-16337](https://linear.app/permit/issue/PER-16337) and
[PER-16345](https://linear.app/permit/issue/PER-16345); it is not their unpublished shared target.
Each entry decides `add`, `retain`, `defer` or `exclude`; any other action fails the gate. A newly
published operation without an exact reviewed entry fails too, as does a decision whose operation
disappeared or changed lifecycle. An operation the SDK leaves out needs an owner that is still open.
An exclusion fails when a public method begins exposing that operation. Local decisions must
be reconciled with the shared artifact when its owner publishes it; adoption is not complete.

## Extraction and shape evidence

The compiler-based extractor starts at the public `Permit` instance type. It follows exposed
API properties, constructor-assigned implementations, inherited aliases and resolved calls
through generated dispatch to HTTP parameter creators. Enforcement JSON serialization retains the
structural input body in the inventory: the compiler verifies the private serializer's native
`JSON.stringify` call and input parameter identity. Removing it, substituting a local lookalike,
or bypassing it remains a measured change. Generated clients alone do not count
as public `Permit` methods. Internal scope discovery remains supporting evidence;
`permit.api.apiKeys.getScope` independently exposes its complete typed result through the
control plane. Explicit helper decisions cover route-free public methods;
new unresolved methods fail instead of disappearing from the inventory.

PER-16949 exposes the six published API-key management operations through `permit.api.apiKeys`.
The compiler and separate wire cases retain API-only routing, bodyless rotation, finite list
filters, complete pagination envelopes and optional response secrets. Successful DTO preservation
and sanitized failure diagnostics are distinct checks; these wrappers do not infer server privilege
or inject selected scope.

PER-22423 exposes three organization and two member operations through `permit.api.organizations`
and `permit.api.members`, for a backend that signs dashboard members in. The other organization,
member and organization invite operations stay excluded. The five calls have no supporting scope
lookup, because their token can be a member's access token, which has no API-key scope.

The same change adds `typeAttributes` to `permit.api.resources.list`. It sends one `attr_<name>`
query parameter for each attribute. The published contract names this prefix only in the description
of `type_attributes`, not as a parameter of the operation, so this check cannot see it change.
`src/api/list-filters.test.ts` fails when the SDK sends other parameters, and
`src/tests/e2e/list-filters.e2e.spec.ts` fails when the API stops filtering by them.

The snapshot includes authored interfaces/type aliases, generated model and request shapes,
resolved generated return types, actual exposed overloads, HTTP paths/methods and transport selection.
Authored function signatures, enums, supporting variable values, class initializers and reachable
declarations (including parameter defaults) are retained alongside generated request/dispatch bodies.
All authored class declarations and generated support modules also have normalized AST fingerprints,
so constructor helpers, static defaults and shared routing changes require review. These conservative
fingerprints are separate from operation coverage and do not establish public reachability.
This deliberately conservative snapshot means:
request-mapping edits behind unchanged signatures require review, and unrelated body edits may
also require a baseline update. The separate strict compiler and wire tests remain necessary.
This is drift evidence, not a proof that every field of every published schema is implemented.

The `exports` section records every name that `src/index.ts` exports, with the snapshot key of its
declaration: `file:Name` for authored code and `Name` for generated code. A failure is labelled
BREAKING when callers lose something they reach through the package root: a removed export or
public `permit` method, a removed or changed overload of a public method, or a removed or changed
member or base type of an exported interface or enum. Other differences, including the removal of
an internal declaration, need review but carry no label.

Source drift includes request/response schemas, model fields, nullability, required fields,
array/envelope shapes, defaults, unions, enum values, reusable components and authentication schemes.
Declared path/operation servers, effective server precedence and all source counts are retained.
Referenced root Path Items are explicitly unsupported and return INVALID until their operation
resolution is implemented and reviewed; they cannot silently reduce the operation inventory.
Documentation annotations are ignored; application property names and literal defaults are retained. Even an
additive source field requires review. That review gate does not reject additive runtime data:
local Axios-boundary tests verify that extra object/row fields and unknown enum-like values
survive supported read/list paths. Existing wrappers that return arrays intentionally unwrap
only the documented envelope.

## PDP routing and source exceptions

`sources.json` pins exact public source URLs, raw-byte hashes, counts and the container image
reference. The full provenance, including alias proof and unavailable capability statuses, is
also pinned in `baseline.json`. Reviewed schema repairs and unspecified bulk-result limitations
remain documented in [the OpenAPI guide](../openapi/README.md), with source defects tracked by
PER-16342.

The check fails when `sources.json` records another PDP image than the one the CI and backend e2e
workflows pin. Whoever moves that pin captures the container contract again, as below.

A running PDP serves its contract at `/openapi.json`, but it starts only with an API key. This
command builds the same document inside the image, without a real key or a network. It replaces only
the PDP's request for its remote configuration:

```sh
image='permitio/pdp-v2:VERSION@sha256:DIGEST'
docker run --name pdp-contract --network none --memory 1g \
  --env PDP_API_KEY=placeholder-not-a-key "$image" python3 -c '
import json

import horizon.pdp
from horizon.startup.schemas import RemoteConfig

horizon.pdp.get_remote_config = RemoteConfig
document = horizon.pdp.PermitPDP().app.openapi()
with open("/tmp/container.json", "w", encoding="utf-8") as file:
    json.dump(document, file, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
'
docker cp pdp-contract:/tmp/container.json container.json
```

1. Run it on the image that `sources.json` still names. The file must have the `sha256` recorded
   there. If it does not, stop: the command no longer gives the contract of that image.
2. Run it on the new image, with another container name, and review what changed.
3. Replace `openapi/pdp/container.json`, then update `image`, `capturedAt`, `sha256` and `counts` in
   `sources.json`, and `containerFactsAlias.sourceSha256`, the hash of `/app/horizon/pdp.py` in the
   image. Copy the result to `provenance` in `baseline.json`.

The pinned image mounts the same facts router under `/facts` and the hidden compatibility
prefix `/v2/facts/{proj_id}/{env_id}`. Only exact method/suffix matches receive container alias
evidence. The source-file digest records this observation; private implementation and deployment
configuration are not published. Other `proxyFactsViaPdp` paths are listed as SDK-only forwarding
with unverified support, never treated as published local PDP operations. The optional OPA path
and retained Elements login supplement also have explicit SDK-only decisions. Missing or stale
exceptions fail the gate.

`factsSyncHeaders` in `sources.json` names the PDP source file that reads `X-Wait-Timeout` and
`X-Timeout-Policy`, with the values it accepts, because no PDP OpenAPI document defines them.
`src/tests/unit/wait-for-sync.spec.ts` fails when the SDK sends other names or policies than that
record, and `src/tests/e2e/local-facts.e2e.spec.ts` fails when a running PDP stops reading them.

The cloud schema lacks container-only routes such as all-tenants. A method's
presence in one source never establishes support in another. Future and moving-latest PDPs need
separate reviewed evidence. [PER-20914](https://linear.app/permit/issue/PER-20914) owns adding
an approved future-PDP contract as a reviewed source inventory. PER-16568 adds complete
authorized-user discovery and role-derived tenant discovery to the published container/cloud
routes; `src/tests/e2e-cloud/cloud-pdp.e2e.spec.ts` covers both on the cloud PDP. PER-16568
retains all-tenants behavior; future deprecation communication belongs to PER-16015. Object
filtering composes the supported bulk operation and adds no server route.

## Reviewing a change

1. Run the local command and inspect the JSON changes and operation rows. Do not delete baseline
   entries, shrink a denominator or relabel an omission solely to make the gate pass.
2. For upstream drift, review the exact public schema delta, source hash and generated effects.
   Update the committed raw snapshot only through the OpenAPI review/generation procedure.
3. Give each new or changed operation an explicit decision, reason and issue owner. Keep an
   unresolved product decision visible; source corrections need their existing source ticket.
4. For an intentional SDK change, inspect its actual route, signature, model and implementation
   changes before replacing that portion of `baseline.json`. Update the reviewed provenance
   alongside source changes. There is no automatic acceptance mode in CI.
5. Run `pnpm verify`, the focused contract tests and the applicable separate wire/backend tests.
   Record the actual test level and runtime; do not copy a static PASS into backend evidence.

The shared parity artifact is an external dependency of PER-16561. Feature additions have
separate owners and independent wire/backend evidence; this check does not implement those
methods or establish live behavior.

## Scheduled review and ownership

The `Published API contract drift` workflow runs weekly and on manual dispatch. It fetches only
allowlisted public schema documents with time and size limits, stores the JSON/Markdown evidence
for 30 days, and fails on drift or incomplete inspection. Local checks also run in `pnpm verify`,
so PR validation does not depend on a mutable external schema.

The owning team for failure triage is `@permitio/r-d`.
Review a failed scheduled run before the next SDK release and link the resolved decision or source
issue in the baseline-change PR. A run on `main` that failed, was cancelled or did not run posts an
alert to Slack when the organization secret `PERMITIO_RND_SLACK_WEBHOOK_URL` is set; without it,
the run logs a warning and GitHub's workflow failure notifications, job summary and retained
artifact remain. No automated ticket creation or cross-SDK owner service is configured by this
change.
