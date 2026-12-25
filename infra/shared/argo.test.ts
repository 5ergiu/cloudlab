import { expect, test } from 'bun:test'
import { argoImage, redisImage, verifyArgoBootstrap } from './argo.js'

function fixture(
  options: {
    image?: string
    serviceType?: string
    replicas?: number
    privileged?: boolean
    memoryLimit?: string
    extraKind?: string
    sequentialInit?: boolean
  } = {},
) {
  const pod = (image: string) => ({
    nodeSelector: { 'kubernetes.io/arch': 'arm64' },
    securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
    containers: [
      {
        image: options.image ?? image,
        securityContext: {
          runAsNonRoot: true,
          privileged: options.privileged ?? false,
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        resources: {
          requests: { cpu: '50m', memory: '64Mi' },
          limits: { cpu: '100m', memory: options.memoryLimit ?? '128Mi' },
        },
      },
    ],
    ...(options.sequentialInit
      ? {
          initContainers: [
            {
              image,
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
              resources: {
                requests: { cpu: '50m', memory: '64Mi' },
                limits: { cpu: '100m', memory: '128Mi' },
              },
            },
          ],
        }
      : {}),
  })
  return {
    items: [
      ...[
        'argocd-application-controller',
        'argocd-server',
        'argocd-repo-server',
        'argocd-redis',
        'argocd-applicationset-controller',
      ].map((name) => ({
        kind: 'Deployment',
        metadata: { name, namespace: 'argocd' },
        spec: {
          replicas: name === 'argocd-applicationset-controller' ? 0 : (options.replicas ?? 1),
          template: { spec: pod(name === 'argocd-redis' ? redisImage : argoImage) },
        },
      })),
      {
        kind: 'Job',
        metadata: { name: 'argocd-redis-secret-init', namespace: 'argocd' },
        spec: { template: { spec: pod(argoImage) } },
      },
      {
        kind: 'ConfigMap',
        metadata: { name: 'argocd-cmd-params-cm', namespace: 'argocd' },
        data: { 'server.insecure': 'false' },
      },
      {
        kind: 'Service',
        metadata: { name: 'argocd-server', namespace: 'argocd' },
        spec: { type: options.serviceType ?? 'ClusterIP' },
      },
      ...(options.extraKind ? [{ kind: options.extraKind, metadata: { name: 'unexpected' } }] : []),
    ],
  }
}

test('Private Argo preflight rejects public services, paid storage and premature repository sync', () => {
  expect(verifyArgoBootstrap(fixture()).activeComponents).toBe(4)
  for (const invalid of [
    fixture({ serviceType: 'LoadBalancer' }),
    fixture({ serviceType: 'NodePort' }),
    fixture({ extraKind: 'PersistentVolumeClaim' }),
    fixture({ extraKind: 'Application' }),
  ])
    expect(() => verifyArgoBootstrap(invalid)).toThrow()
})

test('Argo preflight rejects floating images, privileged pods and budget/replica expansion', () => {
  for (const invalid of [
    fixture({ image: 'quay.io/argoproj/argocd:latest' }),
    fixture({ privileged: true }),
    fixture({ replicas: 2 }),
    fixture({ memoryLimit: '5Gi' }),
  ])
    expect(() => verifyArgoBootstrap(invalid)).toThrow()
})

test('Sequential init containers reserve the per-pod maximum rather than doubling steady-state resources', () => {
  expect(verifyArgoBootstrap(fixture({ sequentialInit: true })).requestsCpuMilli).toBe(
    verifyArgoBootstrap(fixture()).requestsCpuMilli,
  )
  expect(verifyArgoBootstrap(fixture({ sequentialInit: true })).limitsMemoryMi).toBe(
    verifyArgoBootstrap(fixture()).limitsMemoryMi,
  )
})
