# Architecture

Cloudlab uses Pulumi for the OCI foundation and Argo CD for Kubernetes workloads.
The foundation targets OKE Basic and one ARM worker. The GitOps root can enable
media, ingress, monitoring, backups, and private administrative applications
independently after an operator supplies the required bindings.

| Layer | Responsibility |
| --- | --- |
| [Bootstrap](../infra/bootstrap/) | Creates the scoped operator identity used for ongoing infrastructure management. |
| [Guardrails](../infra/guardrails/) | Defines infrastructure budgets, IAM policy, and quota settings. |
| [Cloud foundation](../infra/cloudlab/) | Defines the OKE cluster, worker, network, storage integrations, and optional DNS records. |
| [Cluster bootstrap](../kubernetes/bootstrap/) | Admission policies require static storage bindings and constrain load balancers. |
| [GitOps](../kubernetes/gitops/) | Pins charts and produces Argo CD Applications for the selected components. |
| [Public ingress](../kubernetes/public-ingress/) and [private access](../kubernetes/tailscale/) | Separate public media traffic from private administrative access. |
| [Media](../kubernetes/media-owned/) and [network boundaries](../kubernetes/media-silo/) | Host stateful media applications and isolate download egress. |
| [Backups](../kubernetes/backup/) and [observability](../kubernetes/observability/) | Run config snapshots, restore checks, and endpoint and cluster monitoring. |

Application configuration uses a statically prebound, retained volume. Bulk
media can use a separate SMB share with dedicated permissions. The backup jobs
cover application configurations. Plan separate protection for media files
according to their value and recovery requirements.

The chart defaults disable optional application installations. Real deployment
values, encryption keys, DNS targets, and account-specific evidence belong with
the operator. See [Operations](operations.md) for validation and adaptation.
