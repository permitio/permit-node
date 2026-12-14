# Security policy

## Reporting a security issue

Report security issues in the permitio SDK privately, through GitHub's private reporting: open
<https://github.com/permitio/permit-node/security/advisories/new> (the **Security** tab of this
repository, then **Report a vulnerability**). Please don't open a public issue, pull request or
discussion for it.

Include what you can of:

- the permitio version, and your Node.js version;
- whether you load the SDK with `import` or `require`, and the `Permit` settings that matter
  (leave out the API key and other secrets);
- the steps that show the issue, and what they lead to.

The maintainers follow up in the report, and may ask you there for more detail. When a reported
issue is confirmed, its fix is released, and a GitHub security advisory for it is published with
the release that has the fix. Please keep the issue private until then.

## Supported versions

Bug fixes, security fixes and new features go to the latest minor version. The last 2.x
version, 2.7.x, also gets security fixes, and only those, for 12 months after 3.0.0's release
date. They are released from a `release/2.x` branch made from the 2.7.7 tag, with an npm
provenance attestation. The GitHub attestations and the dependency scan described below cover 3.x
releases only. Security fixes include dependency updates for advisories rated HIGH or above.

| Version            | Supported                                |
| ------------------ | ---------------------------------------- |
| 3.x (latest minor) | Yes                                      |
| 2.7.x              | Security fixes for 12 months after 3.0.0 |
| < 2.7              | No                                       |

permitio 3.0 requires Node.js 22.13.0 or later. To move from 2.x, see the
[migration guide][migration].

## Scope

This policy covers the `permitio` package, the code in this repository. Report an issue in one of
these in its own repository instead:

- the PDP: <https://github.com/permitio/PDP/security/advisories/new>;
- OPAL: <https://github.com/permitio/opal/security/advisories/new>.

For an issue in the Permit cloud service (the Permit API, the Permit app and Elements), or when
you are not sure where the issue is, report it here.

For an issue in the Permit cloud service, the fix is deployed to the service rather than released
here; the maintainers tell you in the report when it is, and no advisory names the permitio
package for it.

## Verifying a release

3.x releases are published to npm by this repository's `.github/workflows/node_sdk_publish.yaml`,
through npm [trusted publishing][trusted], which uses no npm token. npm records a
[provenance attestation][provenance] for each release, naming the repository and the workflow
that published it. 2.7.6 and 2.7.7 have one too; earlier releases don't. In a project that
installed permitio with npm, `npm audit signatures` verifies the attestations of the installed
packages that have one. It doesn't fail for a package that has none, so also check that
permitio's is there:

```sh
npm audit signatures
npm view permitio@3.0.0 dist.attestations
```

For 3.x releases, the same workflow also records two GitHub
[artifact attestations][attestations] for the package archive: its build provenance, and a
CycloneDX SBOM made from the repository's lockfile. To check the provenance with the GitHub CLI:

```sh
npm pack permitio@3.0.0
gh attestation verify permitio-3.0.0.tgz --repo permitio/permit-node
```

## Dependency advisories

permitio 3.x pins its runtime dependencies (axios, pino and pino-pretty) to exact versions. Their
own dependencies are ranges, so your installer picks those releases. CI scans the locked
dependency tree, and installs of the packed archive at the lowest and the newest releases those
ranges allow, with Trivy and pnpm audit: on every pull request and push to `main`, twice a week,
and in the release workflow before it publishes to npm. A fixable HIGH or CRITICAL advisory that
a permitio release can fix fails the scan, and the release workflow does not publish while the
scan fails.

To clear an advisory in a dependency of axios, pino or pino-pretty before the next permitio
release, update it in your lockfile, if their ranges allow the fixed release. An advisory in
axios, pino or pino-pretty themselves needs a permitio release. Dependency advisories are public
already, so open a regular issue for one.

## Using the SDK securely

- The SDK sends the API key in the `Authorization` header of every request: to the Permit API, to
  the PDP, and, for `check()` with `useOpa`, to OPA on port 8181 of the `pdp` host. Keep the key
  in a secret store or the environment (`PERMIT_API_KEY`), not in source code. Without `pdp` or
  `PERMIT_PDP_URL`, the SDK uses `http://localhost:7766`, which is plain HTTP, and OPA calls use
  the same scheme: reach a PDP on another host over HTTPS.
- The SDK doesn't turn off Node.js's HTTPS certificate checks. An `axiosInstance` or
  `opaAxiosInstance` you supply keeps its own settings, and the Axios clients the SDK creates
  start from the global `axios.defaults`. Don't turn certificate checks off in any of them, or
  with `NODE_TLS_REJECT_UNAUTHORIZED=0`.
- The SDK logs at `warn` by default; `log.level` or `PERMIT_LOG_LEVEL` changes it, and `silent`
  turns its logs off. Its logs leave out the API key, other credentials, and identity and
  permission attributes, and its errors don't show a known credential (see
  [Logging and errors][logging]). At `debug` it logs each request's URL, whose path can hold user,
  tenant and resource keys.
- A custom `retryCondition`, and interceptors or adapters on an `axiosInstance` or
  `opaAxiosInstance` you supply, see raw requests: their headers hold the API key, and their
  bodies and responses hold your data. Read only what the decision needs, and don't log or keep
  them.

[migration]: https://github.com/permitio/permit-node/blob/main/MIGRATION.md
[trusted]: https://docs.npmjs.com/trusted-publishers
[provenance]: https://docs.npmjs.com/generating-provenance-statements
[attestations]: https://docs.github.com/en/actions/concepts/security/artifact-attestations
[logging]: https://github.com/permitio/permit-node/blob/main/README.md#logging-and-errors
