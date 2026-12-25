import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { oke, storage } from '../infra/contract.json'
import {
  assertConfigAttachment,
  assertConfigBindings,
  assertReplacementConfigWorker,
  configCapacity,
  configVolumeSchema,
} from '../infra/shared/config-storage.js'
import { createEvidenceRecorder } from '../infra/shared/evidence.js'
import { probeImage, verifiedKubectl } from '../infra/shared/kubernetes.js'
import { privateFile, verifyRuntime } from '../infra/shared/runtime.js'
import { kubernetesVersion } from '../infra/shared/safety.js'
import { loadSettings, ocid } from '../infra/shared/settings.js'

const root = resolve(__dirname, '..')
const privateDir = resolve(homedir(), '.config/cloudlab-example')
const args = process.argv.slice(2)
const settingsPath = args[0]?.startsWith('--') ? undefined : args.shift()
const mode = args.shift() ?? '--dry-run'
if (
  !['--dry-run', '--initialize', '--verify', '--verify-replacement'].includes(mode) ||
  args.length
) {
  throw new Error(
    'Use config:verify [private-settings] [--dry-run|--initialize|--verify|--verify-replacement].',
  )
}
const settings = loadSettings(
  privateFile(settingsPath ?? resolve(privateDir, 'settings.json'), root),
)
if (mode === '--initialize') verifyRuntime(settings, 'cloudlab', root)
const review = z
  .object({
    clusterId: ocid('cluster'),
    nodePoolId: ocid('nodepool'),
    workerInstanceId: ocid('instance'),
    nodeReadyVerified: z.literal(true),
    config: z.object({ id: ocid('volume'), retained: z.literal(true) }),
  })
  .parse(
    JSON.parse(
      readFileSync(privateFile(resolve(privateDir, 'foundation-review.json'), root), 'utf8'),
    ),
  )
const directory = resolve(privateDir, `config-io-${randomUUID()}`)
const { run, sources } = createEvidenceRecorder({
  directory,
  operation: 'Config storage',
  cwd: resolve(root, 'infra/cloudlab'),
  maxBuffer: 16 * 1024 * 1024,
})
function oci(name: string, args: string[]) {
  const output = run('oci', name, [
    '--profile',
    settings.oci.operatorProfile,
    '--auth',
    'api_key',
    '--region',
    settings.oci.region,
    ...args,
  ])
  if (!output.trim() && args.includes('list')) return []
  return JSON.parse(output).data
}
// Keep state in memory. Only the volume protection fields belong in the I/O review.
const exported = spawnSync('pulumi', ['stack', 'export', '--stack', 'dev'], {
  cwd: resolve(root, 'infra/cloudlab'),
  encoding: 'utf8',
  timeout: 60000,
  maxBuffer: 16 * 1024 * 1024,
})
if (exported.error || exported.status !== 0)
  throw new Error('Pulumi stack export failed. Private output suppressed.')
const state = z
  .object({
    deployment: z.object({
      resources: z.array(
        z.object({
          type: z.string(),
          id: z.string().optional(),
          protect: z.boolean().optional(),
          retainOnDelete: z.boolean().optional(),
        }),
      ),
    }),
  })
  .parse(JSON.parse(exported.stdout))
const volumes = state.deployment.resources.filter((item) => item.type === 'oci:Core/volume:Volume')
if (
  volumes.length !== 1 ||
  volumes[0]?.id !== review.config.id ||
  !volumes[0].protect ||
  !volumes[0].retainOnDelete
) {
  throw new Error('The config volume must be the existing unique protected/retained Pulumi volume.')
}
const volume = configVolumeSchema.parse(
  oci('volume', ['bv', 'volume', 'get', '--volume-id', review.config.id]),
)
if (
  volume['availability-domain'] !== settings.oci.availabilityDomain ||
  volume['is-auto-tune-enabled'] === true ||
  volume['autotune-policies']?.length
) {
  throw new Error('Config-volume topology or performance differs from the approved envelope.')
}
const cluster = z
  .object({
    id: ocid('cluster'),
    type: z.literal(oke.type),
    'lifecycle-state': z.literal('ACTIVE'),
    'kubernetes-version': z.literal(kubernetesVersion),
  })
  .parse(oci('cluster', ['ce', 'cluster', 'get', '--cluster-id', review.clusterId]))
const kubeconfig = privateFile(resolve(privateDir, 'kubeconfig'), root)
const kubectl = verifiedKubectl(run, kubeconfig, cluster.id, settings.oci.operatorProfile)
const node = z.object({
  metadata: z.object({ name: z.string(), labels: z.record(z.string(), z.string()) }),
  spec: z.object({ providerID: z.string().optional() }),
  status: z.object({
    nodeInfo: z.object({
      architecture: z.literal('arm64'),
      bootID: z.string().min(1),
      kubeletVersion: z.literal(kubernetesVersion),
    }),
    conditions: z.array(z.object({ type: z.string(), status: z.string() })),
  }),
})
const nodes = z
  .object({ items: z.array(node).length(1) })
  .parse(JSON.parse(kubectl('nodes', ['get', 'nodes', '-o', 'json']))).items
const worker = nodes[0]
if (
  !worker?.status.conditions.some(
    (condition) => condition.type === 'Ready' && condition.status === 'True',
  )
) {
  throw new Error('The single ARM worker must be Ready before config storage verification.')
}
let replacementWorkerId: string | undefined
if (mode === '--verify-replacement') {
  const allocation = z
    .object({
      reviewedAt: z.iso.datetime({ offset: true }),
      replacementVerified: z.literal(true),
      allSubscribedRegionsAndActiveCompartmentsAndAdsAudited: z.literal(true),
      workerInstanceId: ocid('instance'),
      previousWorkerInstanceId: ocid('instance'),
      counts: z.object({
        instances: z.literal(1),
        clusters: z.literal(1),
        volumes: z.literal(1),
        'boot-volumes': z.literal(1),
        buckets: z.literal(0),
        nlbs: z.number().int().min(0).max(1),
        lbs: z.literal(0),
      }),
      sources: z.array(z.object({ file: z.string(), sha256: z.hash('sha256') })).min(1),
    })
    .parse(
      JSON.parse(
        readFileSync(
          privateFile(resolve(privateDir, 'production-allocation-review.json'), root),
          'utf8',
        ),
      ),
    )
  for (const source of allocation.sources)
    if (
      createHash('sha256')
        .update(readFileSync(privateFile(source.file, root)))
        .digest('hex') !== source.sha256
    )
      throw new Error('Replacement allocation evidence changed since review.')
  assertReplacementConfigWorker({
    ...allocation,
    now: Date.now(),
    originalWorkerId: review.workerInstanceId,
    nodeProviderId: worker.spec.providerID ?? '',
  })
  replacementWorkerId = allocation.workerInstanceId
}
const zone = worker.metadata.labels['topology.kubernetes.io/zone']
if (!zone || zone !== settings.oci.availabilityDomain.split(':').at(-1)) {
  throw new Error('The worker topology label does not match the retained volume AD.')
}
const csiNodes = z
  .object({
    items: z.array(
      z.object({
        metadata: z.object({ name: z.string() }),
        spec: z.object({ drivers: z.array(z.object({ name: z.string() })) }),
      }),
    ),
  })
  .parse(JSON.parse(kubectl('csi-nodes', ['get', 'csinode', '-o', 'json'])))
if (
  !csiNodes.items
    .find((item) => item.metadata.name === worker.metadata.name)
    ?.spec.drivers.some((driver) => driver.name === 'blockvolume.csi.oraclecloud.com')
) {
  throw new Error('Oracle block-volume CSI is not registered on the intended worker.')
}
const pv = {
  apiVersion: 'v1',
  kind: 'PersistentVolume',
  metadata: { name: storage.claim },
  spec: {
    capacity: { storage: configCapacity },
    volumeMode: 'Filesystem',
    accessModes: ['ReadWriteOnce'],
    persistentVolumeReclaimPolicy: 'Retain',
    storageClassName: '',
    claimRef: { namespace: 'media', name: storage.claim },
    nodeAffinity: {
      required: {
        nodeSelectorTerms: [
          {
            matchExpressions: [
              { key: 'topology.kubernetes.io/zone', operator: 'In', values: [zone] },
            ],
          },
        ],
      },
    },
    csi: {
      driver: 'blockvolume.csi.oraclecloud.com',
      volumeHandle: volume.id,
      fsType: 'ext4',
      volumeAttributes: {
        'attachment-type': 'paravirtualized',
        vpusPerGB: String(volume['vpus-per-gb']),
      },
    },
  },
}
const pvc = {
  apiVersion: 'v1',
  kind: 'PersistentVolumeClaim',
  metadata: { name: storage.claim, namespace: 'media' },
  spec: {
    accessModes: ['ReadWriteOnce'],
    volumeMode: 'Filesystem',
    storageClassName: '',
    volumeName: storage.claim,
    resources: { requests: { storage: configCapacity } },
  },
}
const list = JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [pv, pvc] })
const existing = z
  .object({
    items: z.array(
      z.object({
        metadata: z.object({ name: z.string() }),
        spec: z.object({
          csi: z.object({ volumeHandle: z.string() }).optional(),
          persistentVolumeReclaimPolicy: z.string().optional(),
        }),
      }),
    ),
  })
  .parse(JSON.parse(kubectl('existing-pvs', ['get', 'pv', '-o', 'json'])))
const bindings = existing.items.filter(
  (item) => item.metadata.name === storage.claim || item.spec.csi?.volumeHandle === volume.id,
)
if (mode === '--initialize' && bindings.length) {
  throw new Error('Config storage already has a PV; use --verify, never reinitialize it.')
}
if (
  (mode === '--verify' || mode === '--verify-replacement') &&
  (bindings.length !== 1 ||
    bindings[0]?.metadata.name !== storage.claim ||
    bindings[0]?.spec.csi?.volumeHandle !== volume.id ||
    bindings[0]?.spec.persistentVolumeReclaimPolicy !== 'Retain')
) {
  throw new Error('Verification requires the original retained config binding.')
}
if (mode === '--verify' || mode === '--verify-replacement')
  assertConfigBindings(
    JSON.parse(kubectl('bound-pv', ['get', 'pv', storage.claim, '-o', 'json'])),
    JSON.parse(kubectl('bound-pvc', ['get', 'pvc', storage.claim, '-n', 'media', '-o', 'json'])),
    volume.id,
    zone,
  )
if (mode === '--initialize') {
  const attachments = z
    .array(z.unknown())
    .parse(
      oci('before-attachments', [
        'compute',
        'volume-attachment',
        'list',
        '--compartment-id',
        volume['compartment-id'],
        '--volume-id',
        volume.id,
        '--all',
      ]),
    )
  if (attachments.length)
    throw new Error('First initialization requires an unattached config volume.')
}
// Admission checks the creation manifest. A retained PV keeps its immutable CSI
// attributes even when OCI changes the live VPU tier. Verify the binding above.
if (mode === '--initialize' || mode === '--dry-run') {
  kubectl(
    'admission',
    ['apply', '--server-side', '--field-manager=cloudlab-bootstrap', '--dry-run=server', '-f', '-'],
    list,
  )
}
const identity = createHash('sha256').update(`${cluster.id}\n${volume.id}\n`).digest('hex')
const name = `config-io-${randomUUID().slice(0, 8)}`
const pod = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name, namespace: 'media' },
  spec: {
    restartPolicy: 'Never',
    activeDeadlineSeconds: 600,
    automountServiceAccountToken: false,
    nodeSelector: { 'kubernetes.io/arch': 'arm64', 'topology.kubernetes.io/zone': zone },
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      fsGroupChangePolicy: 'OnRootMismatch',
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
          readFileSync(resolve(root, 'kubernetes/bootstrap/config-io-probe.py'), 'utf8'),
          '/config',
          identity,
          mode === '--initialize' ? 'initialize' : 'verify',
        ],
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        resources: {
          requests: { cpu: '100m', memory: '64Mi' },
          limits: { cpu: '500m', memory: '128Mi' },
        },
        volumeMounts: [{ name: 'config', mountPath: '/config' }],
      },
    ],
    volumes: [{ name: 'config', persistentVolumeClaim: { claimName: storage.claim } }],
  },
}
kubectl('probe-admission', ['create', '--dry-run=server', '-f', '-'], JSON.stringify(pod))
if (mode === '--dry-run') {
  console.log(
    'Static retained config bindings and bounded probe passed server dry-run; no mount or I/O occurred.',
  )
} else {
  if (mode === '--initialize')
    kubectl(
      'bindings',
      ['apply', '--server-side', '--field-manager=cloudlab-bootstrap', '-f', '-'],
      list,
    )
  kubectl('probe-create', ['create', '-f', '-'], JSON.stringify(pod))
  try {
    try {
      kubectl(
        'probe-wait',
        [
          'wait',
          '--for=jsonpath={.status.phase}=Succeeded',
          `pod/${name}`,
          '-n',
          'media',
          '--timeout=610s',
        ],
        undefined,
        630000,
      )
    } catch (error) {
      try {
        kubectl('probe-failed-logs', ['logs', name, '-n', 'media'])
      } catch (logError) {
        throw new AggregateError(
          [error, logError],
          'Probe failed and its logs could not be captured.',
        )
      }
      throw error
    }
    const logs = kubectl('probe-logs', ['logs', name, '-n', 'media'])
    const result = z
      .object({
        configIoVerified: z.literal(true),
        nonrootUid: z.literal(1000),
        filesystemBytes: z.number().positive(),
        availableBytes: z.number().min(1024 ** 3),
        payloadBytes: z.literal(32 * 1024 ** 2),
        temporaryBytes: z.number().max(64 * 1024 ** 2),
        durableWriteSeconds: z.number().nonnegative(),
        sqliteVersion: z.string(),
        sqliteCommittedTransactions: z.literal(100),
        sqliteCommitMedianSeconds: z.number().nonnegative(),
        sqliteCommitP95Seconds: z.number().nonnegative(),
        applicationPerformanceQualified: z.literal(false),
      })
      .parse(JSON.parse(logs))
    assertConfigAttachment(
      oci('after-attachments', [
        'compute',
        'volume-attachment',
        'list',
        '--compartment-id',
        volume['compartment-id'],
        '--volume-id',
        volume.id,
        '--all',
      ]),
      replacementWorkerId,
    )
    const receipt = {
      reviewedAt: new Date().toISOString(),
      volumeId: volume.id,
      protectedVolume: volumes[0],
      clusterId: cluster.id,
      ...(replacementWorkerId && {
        replacement: {
          workerInstanceId: replacementWorkerId,
          nodeName: worker.metadata.name,
          bootId: worker.status.nodeInfo.bootID,
        },
      }),
      imageDigest: probeImage.split('@')[1],
      ...result,
      encryptedParavirtualizedAttachmentVerified: true,
      platformVerified: false,
      mediaStorageVerified: false,
      sources,
    }
    writeFileSync(
      resolve(privateDir, 'config-storage-review.json'),
      `${JSON.stringify(receipt, null, 2)}\n`,
      { mode: 0o600 },
    )
    console.log(JSON.stringify(result, null, 2))
  } finally {
    kubectl('probe-status', ['get', 'pod', name, '-n', 'media', '-o', 'json'])
    kubectl(
      'probe-cleanup',
      ['delete', 'pod', name, '-n', 'media', '--timeout=60s'],
      undefined,
      90000,
    )
  }
}
