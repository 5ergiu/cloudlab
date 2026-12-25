# Cloudlab

Cloudlab is a self-hosted media and services lab built on Oracle Kubernetes
Engine (OKE), Pulumi TypeScript, and Argo CD. It fits on a single ARM worker and
uses retained storage so that rebuilding a workload does not delete its data.

This repository is the GitOps source for Cloudlab. The infrastructure programs,
Kubernetes charts, CLI, and tests are public. Deployment bindings, credentials,
and state stay in local operator configuration and Kubernetes.

| Area | How it works |
| --- | --- |
| [Infrastructure](infra/) | Pulumi separates identity bootstrap, tenancy guardrails, and application infrastructure. The resource contract bounds the cluster, worker, and storage. |
| [GitOps](kubernetes/gitops/) | An Argo CD root chart pins and coordinates component charts. Optional apps start disabled in the default values. |
| [Networking](kubernetes/media-silo/) | Public media ingress and private administration use separate routes. Calico policies isolate the download workloads and block direct egress where a VPN is required. |
| [Storage and recovery](kubernetes/backup/) | Static claims protect persistent data. Scheduled restic jobs back up application configuration and verify recovery in an isolated directory. |
| [Operator CLI](cli/) | The `cloudlab` command groups configuration checks, previews, setup, and backup operations. |

## Run the checks

Use Node 26.13.1, Python 3.14.10, Bun 1.5.0, Helm 4.3.3, and restic 0.19.1.
The tool pins and installation details are in the [operations guide](docs/operations.md).

```sh
bun install --frozen-lockfile
npm rebuild re2
bun run cloudlab --help
bun run validate
```

Validation runs linting, TypeScript checks, infrastructure tests, Helm render
tests, Python tests, an encrypted restic round trip, and the Pulumi build.
The GitHub workflow runs on a GitHub-hosted runner with read-only permissions.

## Documentation

- [Architecture and resource ownership](docs/architecture.md)
- [Local development and deployment prerequisites](docs/operations.md)
- [Infrastructure cost and resource guardrails](docs/cost-envelope.md)
- [Media storage, cutover, and recovery](docs/media-migration.md)
- [Repository guidance for contributors and agents](AGENTS.md)
