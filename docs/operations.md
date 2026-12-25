# Development and operations

## Local toolchain

Use the Bun version in [package.json](../package.json), the Node and Python
versions in [validate.yml](../.github/workflows/validate.yml), the Helm release
and checksums in [tools/helm.json](../tools/helm.json), and the restic release in
[media-images.json](../kubernetes/gitops/media-images.json). Obtain tools from
their upstream releases. Keep Bun and its TypeScript definitions in sync.

```sh
bun install --frozen-lockfile
npm rebuild re2
bun run cloudlab --help
bun run validate
```

`bun run test` runs the Bun and Python suites. Several tests render charts;
the recovery suite also creates and restores a temporary encrypted restic
repository. `bun run build` bundles the three Pulumi entry points.
`bun run renovate:check` validates the dependency update configuration locally.
Public CI uses GitHub-hosted runners and does not apply manifests.

## Adapting the infrastructure

Start with [config.example.json](../config.example.json) to see the shape of the
private settings. Its zero spend authorizations and placeholder values are
intentional. The doctor command against that file reports missing qualification
and exits nonzero.

Prepare a separate private configuration before running operational commands.
Review the contract, image availability, tenant-wide allocations and pricing
against your cloud account. Keep absolute paths to private settings, provider
credentials, Pulumi state and passphrases outside the checkout. The sample
repository names, domain names, network addresses, and backup volume binding in
the published source need to be adapted for an independent deployment.

Review Pulumi previews and render charts with your selected values before
applying anything. Verify state recovery independently, bind the expected
Kubernetes context explicitly, and check retention before touching existing
storage. Enable workloads individually and verify real storage I/O and network
boundaries before moving data. See [cost guardrails](cost-envelope.md) and
[media recovery](media-migration.md).
