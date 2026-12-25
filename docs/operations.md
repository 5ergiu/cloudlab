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

## GitOps and repository access

Argo CD reads the public Git repository over HTTPS and tracks `main`. Set the
root Application and its Helm `repoURL` to the same public Git URL. Allow that
URL in the Argo project. The sealing key is installed separately using the
private recovery workflow. A public Git source needs no deploy key.

Store deployment settings in `~/.config/cloudlab/settings.json`. Set
`deployment.domain`, `deployment.tailnetDomain`, `deployment.network` and
`deployment.proxyCidrs` to match the operator's reviewed deployment.
Use `deployment.backupVolume` for the external macOS backup mount and UUID.
The route and observability charts accept their real values through local
preparation or the root's Helm values. Keep those values outside Git.

Run `cloudlab gitops configure` to change selected private values. A normal
manifest change takes effect after a push to the deployed branch. Verify the
root and affected applications are synced at the intended commit.

For a separate private repository that still uses ARC, keep its GitHub App
credentials and repository mapping under `~/.config/cloudlab/github-runners/`.
The `app.json` there uses `secret_name` and a `repositories` map alongside the
App and installation IDs. Each map entry gives a repository HTTPS URL and
`maxRunners`. The public GitOps repository uses GitHub-hosted runners.

## Job failure alerts

`CloudlabJobFailed` is the warning for terminal Kubernetes Job failures. It
clears for a retained failed Job when a successful Job from the same CronJob
started later. Active retries and successful Jobs owned by another CronJob
have no effect on the warning. Keep failed Jobs for investigation under the
normal history and cleanup policy. `CloudlabRecoveryOverdue` still monitors
whether the periodic restore check is succeeding.

## Dependency updates

The Renovate workflow runs on a GitHub-hosted runner and targets this repository.
The repository's Actions settings must allow the built-in token to create pull
requests. GitHub may require an approval to run validation on bot-created pull
requests. For automatic PR workflows and updates that edit workflow files, use
a Renovate credential scoped to this repository as the `RENOVATE_TOKEN` Actions
secret. Use the manual dry-run option to inspect planned updates.
