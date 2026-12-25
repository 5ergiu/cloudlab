import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { createEvidenceRecorder } from '../infra/shared/evidence.js'
import { probeImage, verifiedKubectl } from '../infra/shared/kubernetes.js'
import { privateFile } from '../infra/shared/runtime.js'
import { loadSettings } from '../infra/shared/settings.js'

const root = resolve(__dirname, '..')
const dir = resolve(homedir(), '.config/cloudlab-example')
const args = process.argv.slice(2)
const large = args.at(-1) === '--large'
if (large) args.pop()
if (args.length > 1 || args[0]?.startsWith('-'))
  throw new Error('Use smb:verify [private-settings] [--large].')
const settings = loadSettings(privateFile(args[0] ?? resolve(dir, 'settings.json'), root))
const kubeconfig = privateFile(resolve(dir, 'kubeconfig'), root)
const foundation = z
  .object({ clusterId: z.string() })
  .parse(
    JSON.parse(readFileSync(privateFile(resolve(dir, 'foundation-review.json'), root), 'utf8')),
  )
const box = z
  .object({ boxId: z.string(), providerDeleteProtectionVerified: z.literal(true) })
  .parse(
    JSON.parse(readFileSync(privateFile(resolve(dir, 'storage-box-review.json'), root), 'utf8')),
  )
const directory = resolve(dir, `smb-io-${Date.now()}`)
const { run } = createEvidenceRecorder({ directory, operation: 'SMB', cwd: process.cwd() })
const kubectl = verifiedKubectl(run, kubeconfig, foundation.clusterId, settings.oci.operatorProfile)
const application = JSON.parse(
  kubectl('application', ['get', 'application', 'cloudlab-storage', '-n', 'argocd', '-o', 'json']),
)
if (application.status?.sync?.status !== 'Synced')
  throw new Error('Argo storage declarations must be synced before I/O.')
const identity = createHash('sha256').update(`cloudlab-box-${box.boxId}`).digest('hex')
const name = `smb-io-${randomUUID().slice(0, 8)}`
const manifest = {
  apiVersion: 'v1',
  kind: 'Pod',
  metadata: { name, namespace: 'media' },
  spec: {
    restartPolicy: 'Never',
    activeDeadlineSeconds: 600,
    automountServiceAccountToken: false,
    nodeSelector: { 'kubernetes.io/arch': 'arm64' },
    securityContext: {
      runAsNonRoot: true,
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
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
          readFileSync(resolve(root, 'kubernetes/storage/verify-io.py'), 'utf8'),
          '/writer',
          '/reader',
          identity,
          ...(large ? ['--large'] : []),
        ],
        securityContext: {
          allowPrivilegeEscalation: false,
          readOnlyRootFilesystem: true,
          capabilities: { drop: ['ALL'] },
        },
        resources: {
          requests: { cpu: '50m', memory: '64Mi' },
          limits: { cpu: '500m', memory: '128Mi' },
        },
        volumeMounts: [
          { name: 'writer', mountPath: '/writer' },
          { name: 'reader', mountPath: '/reader' },
        ],
      },
    ],
    volumes: [
      { name: 'writer', persistentVolumeClaim: { claimName: 'media-writer' } },
      { name: 'reader', persistentVolumeClaim: { claimName: 'media-reader' } },
    ],
  },
}
kubectl('pod-admission', ['create', '--dry-run=server', '-f', '-'], JSON.stringify(manifest))
kubectl('pod-create', ['create', '-f', '-'], JSON.stringify(manifest))
try {
  try {
    kubectl(
      'pod-wait',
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
    kubectl('pod-status', ['get', 'pod', name, '-n', 'media', '-o', 'json'])
    kubectl('pod-events', [
      'get',
      'events',
      '-n',
      'media',
      '--field-selector',
      `involvedObject.name=${name}`,
      '-o',
      'json',
    ])
    try {
      kubectl('failed-logs', ['logs', name, '-n', 'media'])
    } catch (logError) {
      throw new AggregateError([error, logError], 'SMB mount/probe failed and logs unavailable.')
    }
    throw error
  }
  const result = z
    .object({
      encryptedCifsVerified: z.literal(true),
      serverReadOnlyEnforced: z.literal(true),
      sharedLibraryIdentityVerified: z.literal(true),
      readerIntegrityVerified: z.literal(true),
      hardlinksSupported: z.boolean(),
      payloadBytes: z.literal(large ? 4 * 1024 ** 3 : 32 * 1024 ** 2),
    })
    .passthrough()
    .parse(JSON.parse(kubectl('logs', ['logs', name, '-n', 'media'])))
  writeFileSync(
    resolve(dir, large ? 'smb-large-file-review.json' : 'smb-storage-review.json'),
    `${JSON.stringify(
      {
        reviewedAt: new Date().toISOString(),
        ...result,
        diagnostics: directory,
        failureGuardsQualified: false,
        mediaCutover: false,
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  )
  console.log(JSON.stringify(result, null, 2))
} finally {
  kubectl('cleanup', ['delete', 'pod', name, '-n', 'media', '--timeout=60s'], undefined, 90000)
}
