import { z } from 'zod'

export const argoChartVersion = '10.18.0'
export const argoChartSha256 = '9785aff67197402aab26d7ab3928ac8e611c292dacdee47f0e8ded16c2cd5a47'
export const argoVersion = 'v3.6.1'
export const argoImage =
  'quay.io/argoproj/argocd:v3.6.1@sha256:296e3d74f449b2ce45265613fcb68c18ed7366488360c8ea32f5f2a93d2e5c54'
export const redisImage =
  'public.ecr.aws/docker/library/redis:8.10.3-alpine@sha256:7958cfbb9d152f87dadfbc89f1b0b15938f0b81ff8982feb327476f4911935c3'

const objectSchema = z.object({
  kind: z.string(),
  metadata: z.object({ name: z.string(), namespace: z.string().optional() }),
  spec: z.record(z.string(), z.unknown()).optional(),
  data: z.record(z.string(), z.string()).optional(),
})
const containerSchema = z.object({
  image: z.string(),
  securityContext: z.object({
    runAsNonRoot: z.literal(true).optional(),
    runAsUser: z.number().int().positive().optional(),
    privileged: z.literal(false).optional(),
    allowPrivilegeEscalation: z.literal(false),
    readOnlyRootFilesystem: z.literal(true),
    capabilities: z.object({
      drop: z.array(z.string()).refine((values) => values.includes('ALL')),
      add: z.array(z.string()).length(0).optional(),
    }),
    seccompProfile: z.object({ type: z.literal('RuntimeDefault') }).optional(),
  }),
  resources: z
    .object({
      requests: z.object({ cpu: z.string(), memory: z.string() }),
      limits: z.object({ cpu: z.string(), memory: z.string() }),
    })
    .optional(),
})
const podSchema = z.object({
  nodeSelector: z.object({ 'kubernetes.io/arch': z.literal('arm64') }),
  securityContext: z.object({
    runAsNonRoot: z.literal(true),
    seccompProfile: z.object({ type: z.literal('RuntimeDefault') }),
  }),
  hostNetwork: z.literal(false).optional(),
  hostPID: z.literal(false).optional(),
  hostIPC: z.literal(false).optional(),
  containers: z.array(containerSchema).min(1),
  initContainers: z
    .array(containerSchema.extend({ restartPolicy: z.undefined().optional() }))
    .optional(),
  runtimeClassName: z.undefined().optional(),
  volumes: z
    .array(
      z.object({
        hostPath: z.undefined().optional(),
        persistentVolumeClaim: z.undefined().optional(),
      }),
    )
    .optional(),
})
const allowedKinds = new Set([
  'Service',
  'ServiceAccount',
  'ConfigMap',
  'Secret',
  'Role',
  'RoleBinding',
  'ClusterRole',
  'ClusterRoleBinding',
  'CustomResourceDefinition',
  'Deployment',
  'StatefulSet',
  'Job',
  'PodDisruptionBudget',
])
const expectedReplicas = new Map([
  ['argocd-application-controller', 1],
  ['argocd-server', 1],
  ['argocd-repo-server', 1],
  ['argocd-redis', 1],
  ['argocd-applicationset-controller', 0],
])

function quantity(value: string, unit: 'cpu' | 'memory') {
  const pattern = unit === 'cpu' ? /^(\d+)m$/ : /^(\d+)(Mi|Gi)$/
  const match = value.match(pattern)
  if (!match?.[1]) throw new Error('Unreviewed Argo resource quantity.')
  const amount = Number(match[1]) * (match[2] === 'Gi' ? 1024 : 1)
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new Error('Invalid Argo resource quantity.')
  return amount
}

export function verifyArgoBootstrap(value: unknown) {
  const objects = z.object({ items: z.array(objectSchema) }).parse(value).items
  const found = new Set<string>()
  let hooks = 0
  const totals = { requestsCpuMilli: 0, limitsCpuMilli: 0, requestsMemoryMi: 0, limitsMemoryMi: 0 }
  const dimensions = [
    'requestsCpuMilli',
    'limitsCpuMilli',
    'requestsMemoryMi',
    'limitsMemoryMi',
  ] as const
  function footprint(resources: {
    requests: { cpu: string; memory: string }
    limits: { cpu: string; memory: string }
  }) {
    return {
      requestsCpuMilli: quantity(resources.requests.cpu, 'cpu'),
      limitsCpuMilli: quantity(resources.limits.cpu, 'cpu'),
      requestsMemoryMi: quantity(resources.requests.memory, 'memory'),
      limitsMemoryMi: quantity(resources.limits.memory, 'memory'),
    }
  }
  for (const object of objects) {
    if (!allowedKinds.has(object.kind))
      throw new Error('Argo chart contains an unapproved resource kind.')
    if (object.metadata.namespace && object.metadata.namespace !== 'argocd') {
      throw new Error('Argo chart escapes its bootstrap namespace.')
    }
    if (object.kind === 'Service') {
      z.object({
        type: z.literal('ClusterIP').optional(),
        externalIPs: z.array(z.string()).length(0).optional(),
      }).parse(object.spec)
    }
    if (
      object.metadata.name === 'argocd-cmd-params-cm' &&
      object.data?.['server.insecure'] !== 'false'
    )
      throw new Error('Argo server TLS must remain enabled.')
    if (!['Deployment', 'StatefulSet', 'Job'].includes(object.kind)) continue
    const workload = z
      .object({
        replicas: z.number().int().optional(),
        parallelism: z.number().int().optional(),
        template: z.object({ spec: podSchema }),
      })
      .parse(object.spec)
    let replicas = 1
    if (object.kind === 'Job') {
      if (object.metadata.name !== 'argocd-redis-secret-init' || (workload.parallelism ?? 1) !== 1)
        throw new Error('Unexpected Argo bootstrap Job.')
      hooks++
    } else {
      const expected = expectedReplicas.get(object.metadata.name)
      if (
        expected === undefined ||
        workload.replicas !== expected ||
        found.has(object.metadata.name)
      ) {
        throw new Error('Unexpected Argo component or replica expansion.')
      }
      found.add(object.metadata.name)
      replicas = expected
    }
    const pod = workload.template.spec
    for (const container of [...pod.containers, ...(pod.initContainers ?? [])]) {
      if (![argoImage, redisImage].includes(container.image)) {
        throw new Error('Argo contains an unreviewed or unpinned image.')
      }
    }
    const podTotals = {
      requestsCpuMilli: 0,
      limitsCpuMilli: 0,
      requestsMemoryMi: 0,
      limitsMemoryMi: 0,
    }
    for (const container of pod.containers) {
      if (!container.resources) throw new Error('Argo containers require explicit resource bounds.')
      const bounds = footprint(container.resources)
      for (const dimension of dimensions) podTotals[dimension] += bounds[dimension]
    }
    for (const container of pod.initContainers ?? []) {
      const resources = container.resources ?? {
        requests: { cpu: '10m', memory: '32Mi' },
        limits: { cpu: '100m', memory: '128Mi' },
      }
      const bounds = footprint(resources)
      for (const dimension of dimensions)
        podTotals[dimension] = Math.max(podTotals[dimension], bounds[dimension])
    }
    for (const dimension of dimensions) totals[dimension] += replicas * podTotals[dimension]
  }
  if (
    found.size !== expectedReplicas.size ||
    hooks !== 1 ||
    !objects.some((object) => object.metadata.name === 'argocd-cmd-params-cm')
  ) {
    throw new Error('Argo bootstrap is incomplete.')
  }
  if (
    totals.requestsCpuMilli > 1000 ||
    totals.limitsCpuMilli > 2000 ||
    totals.requestsMemoryMi > 2048 ||
    totals.limitsMemoryMi > 4096
  ) {
    throw new Error('Argo exceeds its reserved bootstrap CPU/memory envelope.')
  }
  return { resources: objects.length, activeComponents: 4, ...totals }
}
