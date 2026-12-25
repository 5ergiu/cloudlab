import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { argoVersion } from '../infra/shared/argo.js'
import { bindArgoBootstrap } from '../infra/shared/argo-bootstrap-values.js'
import { createEvidenceRecorder } from '../infra/shared/evidence.js'
import { probeImage, verifiedKubectl } from '../infra/shared/kubernetes.js'
import { privateFile } from '../infra/shared/runtime.js'
import { deploymentLabelPrefix, loadSettings } from '../infra/shared/settings.js'

const root = resolve(__dirname, '..')
const dir = resolve(homedir(), '.config/cloudlab')
const settings = loadSettings(privateFile(process.argv[2] ?? resolve(dir, 'settings.json'), root))
const identity = z
  .object({
    clusterId: z.string(),
    argoVersion: z.literal(argoVersion),
    serverIdentityEncrypted: z.literal(true),
    tlsCertificateSha256: z.string(),
  })
  .parse(
    JSON.parse(
      readFileSync(privateFile(resolve(dir, 'argocd-identity-review.json'), root), 'utf8'),
    ),
  )
const directory = resolve(dir, `argo-network-${Date.now()}`)
const { run, sources } = createEvidenceRecorder({ directory, operation: 'Argo network', cwd: root })
const kubeconfig = privateFile(resolve(dir, 'kubeconfig'), root)
const kubectl = verifiedKubectl(run, kubeconfig, identity.clusterId, settings.oci.operatorProfile)
const namespace = z
  .object({ metadata: z.object({ labels: z.record(z.string(), z.string()) }) })
  .parse(JSON.parse(kubectl('namespace', ['get', 'namespace', 'argocd', '-o', 'json'])))
if (
  namespace.metadata.labels['pod-security.kubernetes.io/enforce'] !== 'restricted' ||
  namespace.metadata.labels['pod-security.kubernetes.io/enforce-version'] !== 'v1.36' ||
  namespace.metadata.labels[`${deploymentLabelPrefix(settings)}/owner`] !== 'bootstrap'
) {
  throw new Error(
    'The live Argo namespace lost its restricted bootstrap ownership/security labels.',
  )
}
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, normalize(entry)]),
    )
  }
  return value
}
const guards = z
  .array(
    z.object({
      kind: z.string(),
      spec: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .parse(
    Bun.YAML.parse(
      bindArgoBootstrap(
        readFileSync(resolve(root, 'kubernetes/argocd/bootstrap.yaml'), 'utf8'),
        settings,
      ),
    ),
  )
const desiredPolicy = guards.find((object) => object.kind === 'NetworkPolicy')?.spec
const policy = JSON.parse(
  kubectl('policy', ['get', 'networkpolicy', 'argocd-boundary', '-n', 'argocd', '-o', 'json']),
)
if (
  !desiredPolicy ||
  JSON.stringify(normalize(policy.spec)) !== JSON.stringify(normalize(desiredPolicy))
) {
  throw new Error('The live Argo boundary differs from the reviewed policy.')
}
const quota = JSON.parse(
  kubectl('quota', ['get', 'resourcequota', 'argocd-bootstrap', '-n', 'argocd', '-o', 'json']),
)
const desiredQuota = guards.find((object) => object.kind === 'ResourceQuota')?.spec?.hard
if (
  !desiredQuota ||
  JSON.stringify(normalize(quota.spec.hard)) !== JSON.stringify(normalize(desiredQuota)) ||
  JSON.stringify(normalize(quota.status.hard)) !== JSON.stringify(normalize(desiredQuota))
) {
  throw new Error(
    'The Argo CPU/memory/storage/service quota is not effective at the reviewed bounds.',
  )
}
const encoded = kubectl('public-certificate', [
  'get',
  'secret',
  'argocd-secret',
  '-n',
  'argocd',
  '-o',
  'jsonpath={.data.tls\\.crt}',
])
const certificate = Buffer.from(encoded, 'base64').toString('utf8')
if (createHash('sha256').update(certificate).digest('hex') !== identity.tlsCertificateSha256) {
  throw new Error('The live Argo certificate differs from its encrypted identity backup.')
}
const created: Array<{ name: string; namespace: string }> = []
const results: Array<Record<string, boolean>> = []
try {
  for (const [namespace, mode, label] of [
    ['argocd', 'allow', 'allow-before'],
    ['default', 'deny', 'deny'],
    ['argocd', 'allow', 'allow-after'],
  ] as const) {
    const name = `argo-network-${randomUUID().slice(0, 8)}`
    kubectl(
      `${label}-create`,
      ['create', '-f', '-'],
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { name, namespace },
        spec: {
          restartPolicy: 'Never',
          activeDeadlineSeconds: 90,
          automountServiceAccountToken: false,
          nodeSelector: { 'kubernetes.io/arch': 'arm64' },
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 1000,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: 'probe',
              image: probeImage,
              command: [
                'python',
                '-B',
                '-c',
                readFileSync(resolve(root, 'kubernetes/argocd/verify-network.py'), 'utf8'),
                mode,
                certificate,
              ],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
              resources: {
                requests: { cpu: '10m', memory: '16Mi' },
                limits: { cpu: '100m', memory: '64Mi' },
              },
            },
          ],
        },
      }),
    )
    created.push({ name, namespace })
    try {
      kubectl(
        `${label}-wait`,
        [
          'wait',
          '--for=jsonpath={.status.phase}=Succeeded',
          `pod/${name}`,
          '-n',
          namespace,
          '--timeout=100s',
        ],
        undefined,
        120000,
      )
    } catch (error) {
      try {
        kubectl(`${label}-failed-logs`, ['logs', name, '-n', namespace])
      } catch (logError) {
        throw new AggregateError(
          [error, logError],
          'Argo probe failed and logs could not be captured.',
        )
      }
      throw error
    }
    results.push(
      z
        .record(z.string(), z.literal(true))
        .parse(JSON.parse(kubectl(`${label}-logs`, ['logs', name, '-n', namespace]))),
    )
  }
} finally {
  for (const pod of created) {
    kubectl(
      `${pod.name}-cleanup`,
      ['delete', 'pod', pod.name, '-n', pod.namespace, '--timeout=60s'],
      undefined,
      90000,
    )
  }
}
const combined: Record<string, boolean> = {}
for (const result of results) Object.assign(combined, result)
for (const key of [
  'argoHttpsCertificateAndHealthVerified',
  'dnsAndVerifiedHttpsEgress',
  'metadataDenied',
  'crossNamespaceIngressDenied',
]) {
  if (combined[key] !== true) throw new Error('Argo network acceptance is incomplete.')
}
const reviewPath = privateFile(resolve(dir, 'argocd-bootstrap-review.json'), root)
const review = JSON.parse(readFileSync(reviewPath, 'utf8'))
review.networkReviewedAt = new Date().toISOString()
review.metadataNetworkEnforcementTested = true
review.tlsEndpointVerified = true
review.networkAcceptance = {
  ...combined,
  certificateSha256: identity.tlsCertificateSha256,
  sources,
}
writeFileSync(reviewPath, `${JSON.stringify(review, null, 2)}\n`, { mode: 0o600 })
console.log(
  JSON.stringify(
    { ...combined, privateResourceQuotaEffective: true, platformVerified: false },
    null,
    2,
  ),
)
