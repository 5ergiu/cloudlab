# Contributor and agent instructions

Read [Architecture](docs/architecture.md) and [Operations](docs/operations.md)
before changing the infrastructure, charts, or operator tooling. Consult the
[cost envelope](docs/cost-envelope.md) for resource changes and the
[media recovery guide](docs/media-migration.md) before touching stateful workloads.

- Keep credentials, private values, account and resource identifiers, real
  endpoints, state exports, deployment evidence, and backups outside Git and CI
  output. Use reserved example domains and documentation addresses in fixtures.
- Use the pinned tools and run `bun run validate` before proposing a change.
  Keep public validation on GitHub-hosted runners with read-only permissions.
  Restrict dependency automation to this repository and keep deployment
  credentials outside GitHub Actions.
- Preserve the protections on persistent volumes and storage accounts. Treat
  replacement, deletion, and expansion as separate operations that require an
  operator-reviewed plan.
- Prefer always-free resources where practical. Qualify new paid provisioned
  resources before creating them. Network traffic may flow according to workload
  requirements, subject to security policies and provider service limits.
- Validate Helm output and Pulumi previews locally. Report live verification
  separately and only when it has actually been run in an authorized environment.
- Keep provider image and OKE version updates in a dedicated review. Keep
  rendered private values and incident details out of public issues and examples.
