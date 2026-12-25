import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { storage } from '../../infra/contract.json'
import { configCapacity } from '../../infra/shared/config-storage.js'
import { assertKubeconfigBinding } from '../../infra/shared/kubernetes.js'
import { privateFile, verifyRuntime } from '../../infra/shared/runtime.js'
import { loadSettings } from '../../infra/shared/settings.js'
import ports from '../../kubernetes/public-ingress/ports.json'
import { verifyNetworkBoundary } from './verify-network-boundary.js'

const root = resolve(__dirname, '../..')
const privateDir = resolve(homedir(), '.config/cloudlab')
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
if (!settings.evidence.workerViable) throw new Error('Verify the live worker before bootstrap.')
const review = z
  .object({ clusterId: z.string(), nodeReadyVerified: z.literal(true) })
  .parse(
    JSON.parse(
      readFileSync(privateFile(resolve(privateDir, 'foundation-review.json'), root), 'utf8'),
    ),
  )
const kubeconfig = privateFile(resolve(privateDir, 'kubeconfig'), root)
const env = {
  ...process.env,
  OCI_CLI_PROFILE: settings.oci.operatorProfile,
  OCI_CLI_AUTH: 'api_key',
  SUPPRESS_LABEL_WARNING: 'True',
}
function run(name: string, args: string[], timeout = 60000) {
  const result = spawnSync('kubectl', ['--kubeconfig', kubeconfig, ...args], {
    env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  })
  writeFileSync(resolve(privateDir, `k8s-guards-${name}.stderr`), result.stderr ?? '', {
    mode: 0o600,
  })
  if (result.error || result.status !== 0)
    throw new Error(`Kubernetes ${name} failed; private diagnostics saved.`)
  return result.stdout
}
const config = JSON.parse(run('context', ['config', 'view', '-o', 'json']))
assertKubeconfigBinding(config, review.clusterId, settings.oci.operatorProfile)
const manifest = resolve(root, 'kubernetes/bootstrap/cost-guards.yaml')
run('dry-run', [
  'apply',
  '--server-side',
  '--field-manager=cloudlab-bootstrap',
  '--dry-run=server',
  '-f',
  manifest,
])
run('storage-class', [
  'patch',
  'storageclass',
  'oci-bv',
  '--type=merge',
  '--patch-file',
  resolve(root, 'kubernetes/bootstrap/no-default-storage-class.json'),
])
run('apply', ['apply', '--server-side', '--field-manager=cloudlab-bootstrap', '-f', manifest])
function admission(name: string, object: object, denialMessage?: string) {
  const result = spawnSync(
    'kubectl',
    ['--kubeconfig', kubeconfig, 'apply', '--dry-run=server', '-f', '-'],
    { env, input: JSON.stringify(object), encoding: 'utf8', timeout: 60000 },
  )
  writeFileSync(resolve(privateDir, `k8s-guards-${name}.stderr`), result.stderr, { mode: 0o600 })
  if (
    denialMessage
      ? result.status === 0 || !result.stderr.includes(denialMessage)
      : result.status !== 0
  ) {
    throw new Error(`Admission check ${name} failed; private diagnostics saved.`)
  }
}
const service = {
  apiVersion: 'v1',
  kind: 'Service',
  metadata: { name: 'cloudlab-denied-lb', namespace: 'default' },
  spec: { type: 'LoadBalancer', ports: [{ port: ports.https, targetPort: ports.target }] },
}
admission('unapproved-lb', service, 'Only the reviewed')
admission('approved-nlb', {
  ...service,
  metadata: {
    name: 'media-ingress',
    namespace: 'ingress',
    annotations: { 'oci.oraclecloud.com/load-balancer-type': 'nlb' },
  },
  spec: {
    type: 'LoadBalancer',
    externalTrafficPolicy: 'Local',
    healthCheckNodePort: ports.health,
    ports: [{ port: ports.https, targetPort: ports.target, nodePort: ports.node }],
  },
})
const claim = {
  apiVersion: 'v1',
  kind: 'PersistentVolumeClaim',
  metadata: { name: 'cloudlab-storage-check', namespace: 'media' },
  spec: {
    accessModes: ['ReadWriteOnce'],
    resources: { requests: { storage: configCapacity } },
    storageClassName: 'oci-bv',
  },
}
admission('dynamic-storage', claim, 'Storage must')
admission('static-storage', {
  ...claim,
  spec: { ...claim.spec, storageClassName: '', volumeName: storage.claim },
})
const volume = {
  apiVersion: 'v1',
  kind: 'PersistentVolume',
  metadata: { name: 'cloudlab-retention-check' },
  spec: {
    capacity: { storage: configCapacity },
    accessModes: ['ReadWriteOnce'],
    persistentVolumeReclaimPolicy: 'Delete',
    storageClassName: '',
    csi: { driver: 'blockvolume.csi.oraclecloud.com', volumeHandle: 'dry-run-only-not-created' },
  },
}
admission('unretained-volume', volume, 'Persistent volumes must')
admission('retained-volume', {
  ...volume,
  spec: { ...volume.spec, persistentVolumeReclaimPolicy: 'Retain' },
})
const policies = JSON.parse(
  run('policy-status', [
    'get',
    'validatingadmissionpolicies',
    'cloudlab-load-balancer',
    'cloudlab-static-storage',
    'cloudlab-retained-volumes',
    '-o',
    'json',
  ]),
)
if (
  policies.items.some(
    (policy: { status?: { typeChecking?: { expressionWarnings?: unknown[] } } }) =>
      policy.status?.typeChecking?.expressionWarnings?.length,
  )
) {
  throw new Error('Admission expressions report type-checking warnings.')
}
if (process.argv.includes('--network')) {
  const calico = resolve(root, 'kubernetes/calico')
  const rendered = JSON.parse(
    run('calico-render', [
      'apply',
      '--server-side',
      '--field-manager=cloudlab-bootstrap',
      '--dry-run=server',
      '-k',
      calico,
      '-o',
      'json',
    ]),
  )
  const daemonset = rendered.items.find(
    (item: { kind: string; metadata: { name: string } }) =>
      item.kind === 'DaemonSet' && item.metadata.name === 'calico-node',
  )
  const spec = daemonset?.spec.template.spec
  const node = spec?.containers.find(
    (container: { name: string }) => container.name === 'calico-node',
  )
  if (
    !node ||
    !Array.isArray(node.volumeMounts) ||
    spec.initContainers?.length ||
    node.envFrom?.length ||
    spec.volumes.some((volume: { name: string }) => /^cni-/.test(volume.name)) ||
    node.volumeMounts.some((volume: { name: string }) => /^cni-/.test(volume.name)) ||
    ['lib-modules', 'xtables-lock', 'var-run-calico', 'var-lib-calico', 'policysync', 'bpffs'].some(
      (name) => !node.volumeMounts.some((volume: { name: string }) => volume.name === name),
    ) ||
    !node.env.some(
      (variable: { name: string; value: string }) =>
        variable.name === 'FELIX_INTERFACEPREFIX' && variable.value === 'oci',
    ) ||
    node.env.some((variable: { name: string }) => variable.name === 'FELIX_TYPHAK8SSERVICENAME')
  ) {
    throw new Error('Rendered Calico does not preserve the OCI CNI policy-only boundary.')
  }
  run('calico-apply', [
    'apply',
    '--server-side',
    '--field-manager=cloudlab-bootstrap',
    '-k',
    calico,
  ])
  run(
    'calico-node',
    ['rollout', 'status', 'daemonset/calico-node', '-n', 'kube-system', '--timeout=180s'],
    210000,
  )
  run(
    'calico-controller',
    [
      'rollout',
      'status',
      'deployment/calico-kube-controllers',
      '-n',
      'kube-system',
      '--timeout=180s',
    ],
    210000,
  )
  run('media-network-policy', [
    'apply',
    '--server-side',
    '--field-manager=cloudlab-bootstrap',
    '-f',
    resolve(root, 'kubernetes/media/network-policy.yaml'),
  ])
  verifyNetworkBoundary(kubeconfig, env, settings.deployment?.network.podSubnet)
  console.log('Installed Calico policy-only networking and verified the media boundary.')
}
console.log('Applied and server-dry-run verified static-storage and reviewed-NLB admission guards.')
