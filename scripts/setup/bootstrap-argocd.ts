import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import {
  argoChartSha256,
  argoChartVersion,
  argoImage,
  argoVersion,
  redisImage,
  verifyArgoBootstrap,
} from '../../infra/shared/argo.js'
import { bindArgoBootstrap } from '../../infra/shared/argo-bootstrap-values.js'
import { createEvidenceRecorder } from '../../infra/shared/evidence.js'
import { verifiedKubectl } from '../../infra/shared/kubernetes.js'
import { privateFile, verifyRuntime } from '../../infra/shared/runtime.js'
import { kubernetesVersion } from '../../infra/shared/safety.js'
import { deploymentLabelPrefix, loadSettings } from '../../infra/shared/settings.js'

const root = resolve(__dirname, '../..')
const privateDir = resolve(homedir(), '.config/cloudlab')
const mode = process.argv[3] ?? '--dry-run'
if (!['--dry-run', '--install', '--verify'].includes(mode) || process.argv.length > 4) {
  throw new Error(
    'Use argo:bootstrap /absolute/private/settings.json [--dry-run|--install|--verify].',
  )
}
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
const foundation = z
  .object({ clusterId: z.string(), nodeReadyVerified: z.literal(true) })
  .parse(
    JSON.parse(
      readFileSync(privateFile(resolve(privateDir, 'foundation-review.json'), root), 'utf8'),
    ),
  )
const directory = resolve(privateDir, `argo-bootstrap-${Date.now()}`)
const { run, sources } = createEvidenceRecorder({
  directory,
  operation: 'Argo bootstrap',
  cwd: root,
  pulumiCwd: resolve(root, 'infra/cloudlab'),
  maxBuffer: 32 * 1024 * 1024,
})
const env = { ...process.env, SUPPRESS_LABEL_WARNING: 'True' }
const kubeconfig = privateFile(resolve(privateDir, 'kubeconfig'), root)
const kubectl = verifiedKubectl(run, kubeconfig, foundation.clusterId, settings.oci.operatorProfile)
function helm(name: string, args: string[], timeout = 60000) {
  return run(
    'helm',
    name,
    ['--kubeconfig', kubeconfig, '--namespace', 'argocd', ...args],
    undefined,
    timeout,
  )
}
const nodes = z
  .object({
    items: z
      .array(
        z.object({
          status: z.object({
            nodeInfo: z.object({
              architecture: z.literal('arm64'),
              kubeletVersion: z.literal(kubernetesVersion),
            }),
            conditions: z.array(z.object({ type: z.string(), status: z.string() })),
          }),
        }),
      )
      .length(1),
  })
  .parse(JSON.parse(kubectl('nodes', ['get', 'nodes', '-o', 'json'])))
if (
  !nodes.items[0]?.status.conditions.some(
    (condition) => condition.type === 'Ready' && condition.status === 'True',
  )
) {
  throw new Error('The intended single ARM worker must be Ready before Argo bootstrap.')
}
const releases = z
  .array(z.object({ name: z.string(), status: z.string(), chart: z.string() }))
  .parse(JSON.parse(helm('releases', ['list', '--filter', '^argocd$', '--max', '0', '-o', 'json'])))
if (mode === '--install' && releases.length) {
  throw new Error(
    'An Argo release already exists; do not overwrite, reset or roll it back automatically.',
  )
}
if (
  mode === '--verify' &&
  (releases.length !== 1 ||
    releases[0]?.status !== 'deployed' ||
    releases[0]?.chart !== `argo-cd-${argoChartVersion}`)
) {
  throw new Error('Verification requires the existing qualified deployed Argo release.')
}
const chart = resolve(directory, `argo-cd-${argoChartVersion}.tgz`)
run(
  'curl',
  'chart-download',
  [
    '--fail',
    '--silent',
    '--show-error',
    '--location',
    '--max-time',
    '90',
    '--output',
    chart,
    `https://github.com/argoproj/argo-helm/releases/download/argo-cd-${argoChartVersion}/argo-cd-${argoChartVersion}.tgz`,
  ],
  undefined,
  100000,
)
if (createHash('sha256').update(readFileSync(chart)).digest('hex') !== argoChartSha256) {
  throw new Error('The pinned official Argo chart content changed.')
}
const values = resolve(root, 'kubernetes/argocd/values.yaml')
const rendered = helm('render', [
  'template',
  'argocd',
  chart,
  '--include-crds',
  '--kube-version',
  kubernetesVersion.slice(1),
  '--values',
  values,
])
const renderedObjects: unknown = { items: Bun.YAML.parse(rendered) }
const inspection = verifyArgoBootstrap(renderedObjects)
const objects = z
  .object({
    items: z.array(
      z.object({
        kind: z.string(),
        metadata: z.object({ name: z.string() }),
        spec: z.record(z.string(), z.unknown()).optional(),
      }),
    ),
  })
  .parse(renderedObjects)
if (mode === '--dry-run') {
  console.log(
    JSON.stringify(
      {
        ...inspection,
        chartSha256Verified: true,
        liveInstallationPerformed: false,
        namespaceServerAdmissionPending: true,
      },
      null,
      2,
    ),
  )
  process.exit(0)
}
const configFile = privateFile(resolve(privateDir, 'Pulumi.cloudlab.dev.yaml'), root)
if (mode === '--install') {
  const recovery = z
    .object({
      reviewedAt: z.iso.datetime(),
      restoredPulumiSecretDecryptionVerified: z.literal(true),
    })
    .parse(
      JSON.parse(
        readFileSync(privateFile(resolve(privateDir, 'recovery-review.json'), root), 'utf8'),
      ),
    )
  if (Date.now() - Date.parse(recovery.reviewedAt) > 60 * 60_000) {
    throw new Error('Run the encrypted external recovery drill before installing Argo.')
  }
  const config = JSON.parse(
    run('pulumi', 'config-presence', [
      'config',
      '--json',
      '--stack',
      'dev',
      '--config-file',
      configFile,
    ]),
  )
  if (config['cloudlab:argocdAdminPassword']) {
    throw new Error(
      'An Argo admin credential is already prepared; use an explicit recovery workflow.',
    )
  }
  const namespaces = z
    .object({
      items: z.array(
        z.object({
          metadata: z.object({
            name: z.string(),
            labels: z.record(z.string(), z.string()).optional(),
          }),
        }),
      ),
    })
    .parse(JSON.parse(kubectl('namespaces', ['get', 'namespace', '-o', 'json'])))
  const namespace = namespaces.items.find((item) => item.metadata.name === 'argocd')
  if (
    namespace &&
    namespace.metadata.labels?.[`${deploymentLabelPrefix(settings)}/owner`] !== 'bootstrap'
  ) {
    throw new Error('Do not take ownership of an existing unrelated Argo namespace.')
  }
  const bootstrap = readFileSync(resolve(root, 'kubernetes/argocd/bootstrap.yaml'), 'utf8')
  kubectl(
    'namespace-guards',
    ['apply', '--server-side', '--field-manager=cloudlab-bootstrap', '-f', '-'],
    bindArgoBootstrap(bootstrap, settings),
  )
  kubectl(
    'chart-admission',
    [
      'apply',
      '--server-side',
      '--field-manager=cloudlab-bootstrap',
      '--dry-run=server',
      '--namespace',
      'argocd',
      '-f',
      '-',
    ],
    rendered,
  )
  let index = 0
  for (const object of objects.items) {
    if (!['Deployment', 'StatefulSet', 'Job'].includes(object.kind)) continue
    const template = z
      .object({ template: z.object({ spec: z.record(z.string(), z.unknown()) }) })
      .parse(object.spec).template
    kubectl(
      `pod-admission-${index}`,
      ['create', '--dry-run=server', '-f', '-'],
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Pod',
        metadata: { name: `argo-preflight-${index++}`, namespace: 'argocd' },
        // Helm has not created its service accounts during this admission-only check.
        spec: {
          ...template.spec,
          serviceAccountName: 'default',
          automountServiceAccountToken: false,
        },
      }),
    )
  }
  helm(
    'install',
    [
      'install',
      'argocd',
      chart,
      '--values',
      values,
      '--wait',
      '--wait-for-jobs',
      '--timeout',
      '10m',
    ],
    660000,
  )
}
for (const [kind, name] of [
  ['statefulset', 'argocd-application-controller'],
  ['deployment', 'argocd-server'],
  ['deployment', 'argocd-repo-server'],
  ['deployment', 'argocd-redis'],
]) {
  kubectl(
    `ready-${name}`,
    ['rollout', 'status', `${kind}/${name}`, '--namespace', 'argocd', '--timeout=120s'],
    undefined,
    150000,
  )
}
const pods = z
  .object({
    items: z.array(
      z.object({
        spec: z.object({ containers: z.array(z.object({ image: z.string() })) }),
        status: z.object({
          phase: z.string(),
          conditions: z.array(z.object({ type: z.string(), status: z.string() })).optional(),
        }),
      }),
    ),
  })
  .parse(JSON.parse(kubectl('live-pods', ['get', 'pods', '-n', 'argocd', '-o', 'json'])))
const running = pods.items.filter((pod) => pod.status.phase !== 'Succeeded')
if (
  running.some((pod) =>
    pod.spec.containers.some((container) => ![argoImage, redisImage].includes(container.image)),
  )
) {
  throw new Error('A live Argo pod uses an unreviewed image.')
}
if (
  running.length !== 4 ||
  running.some(
    (pod) =>
      pod.status.phase !== 'Running' ||
      !pod.status.conditions?.some(
        (condition) => condition.type === 'Ready' && condition.status === 'True',
      ),
  )
) {
  throw new Error('The four intended Argo components are not all Ready.')
}
const services = z
  .object({ items: z.array(z.object({ spec: z.object({ type: z.literal('ClusterIP') }) })) })
  .parse(JSON.parse(kubectl('live-services', ['get', 'services', '-n', 'argocd', '-o', 'json'])))
const claims = z
  .object({ items: z.array(z.unknown()).length(0) })
  .parse(JSON.parse(kubectl('live-claims', ['get', 'pvc', '-n', 'argocd', '-o', 'json'])))
const applications = z
  .object({ items: z.array(z.unknown()).length(0) })
  .parse(
    JSON.parse(kubectl('live-applications', ['get', 'applications', '-n', 'argocd', '-o', 'json'])),
  )
if (mode === '--install') {
  const password = spawnSync(
    'kubectl',
    [
      '--kubeconfig',
      kubeconfig,
      '-n',
      'argocd',
      'get',
      'secret',
      'argocd-initial-admin-secret',
      '-o',
      'jsonpath={.data.password}',
    ],
    { env, encoding: 'utf8', timeout: 30000 },
  )
  if (password.status !== 0)
    throw new Error('Initial Argo password retrieval failed; output suppressed.')
  const plaintext = Buffer.from(password.stdout, 'base64').toString('utf8')
  if (plaintext.length < 12 || plaintext.length > 256 || plaintext.includes('\n')) {
    throw new Error('The initial Argo password has an unexpected shape; output suppressed.')
  }
  const stored = spawnSync(
    'pulumi',
    [
      'config',
      'set',
      'cloudlab:argocdAdminPassword',
      '--secret',
      '--stack',
      'dev',
      '--config-file',
      configFile,
      '--non-interactive',
    ],
    {
      cwd: resolve(root, 'infra/cloudlab'),
      env,
      input: `${plaintext}\n`,
      encoding: 'utf8',
      timeout: 30000,
    },
  )
  if (stored.status !== 0)
    throw new Error('Encrypted Argo password storage failed; output suppressed.')
}
const secretConfig = JSON.parse(
  run('pulumi', 'admin-secret-status', [
    'config',
    '--json',
    '--stack',
    'dev',
    '--config-file',
    configFile,
  ]),
)
if (!secretConfig['cloudlab:argocdAdminPassword']?.secret) {
  throw new Error('Argo administrator password is not saved encrypted outside Git.')
}
const receipt = {
  reviewedAt: new Date().toISOString(),
  argoVersion,
  argoChartVersion,
  chartSha256: argoChartSha256,
  ...inspection,
  readyComponents: 4,
  privateClusterIpServices: services.items.length,
  persistentVolumeClaims: claims.items.length,
  rootApplications: applications.items.length,
  adminPasswordEncrypted: true,
  adminPasswordRotationPending: true,
  repositoryAccessConfigured: false,
  metadataNetworkEnforcementTested: false,
  tlsEndpointVerified: false,
  platformVerified: false,
  sources,
}
writeFileSync(
  resolve(privateDir, 'argocd-bootstrap-review.json'),
  `${JSON.stringify(receipt, null, 2)}\n`,
  { mode: 0o600 },
)
console.log(JSON.stringify({ ...receipt, sources: undefined }, null, 2))
