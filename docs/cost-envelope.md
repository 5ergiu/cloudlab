# Cost and resource guardrails

The [resource contract](../infra/contract.json) describes the design envelope
for the foundation. The design uses one OKE Basic cluster, one A1 worker, one
reviewed network load balancer, and bounded block storage. Static storage and
reviewed service shapes are enforced by the [admission policies](../kubernetes/bootstrap/cost-guards.yaml).

Prefer Always Free resources where applicable. Before creating paid provisioned
resources, verify provider pricing, tenancy-wide allocations, and operator
approval. Evaluate optional storage services separately and check the effect of
replacements and expansions. The example configuration starts with provisioning
disabled and a zero cost allowance.

Budgets provide notifications. Network traffic follows application requirements,
service limits, and security policies. Review actual provider allocations after
a change and record the result in private operational evidence.
