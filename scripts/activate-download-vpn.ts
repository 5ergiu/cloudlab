import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  airvpnProfileSchema,
  downloadClientPolicy,
  singBoxConfig,
  VPN_GATEWAY,
  VPN_RUNTIME_SECRET,
  vpnGatewayResources,
} from '../infra/shared/download-vpn.js'
import { assertKubeconfigBinding } from '../infra/shared/kubernetes.js'
import { operationDirectory } from '../infra/shared/operation-directory.js'
import { privateFile, verifyRuntime } from '../infra/shared/runtime.js'
import { loadSettings } from '../infra/shared/settings.js'

const root = resolve(__dirname, '..')
const privateDir = resolve(homedir(), '.config/cloudlab-example')
const mode = process.argv[3] ?? '--dry-run'
if (process.argv.length > 4 || !['--dry-run', '--deploy', '--verify'].includes(mode))
  throw new Error('Use vpn:activate <private-settings> [--dry-run|--deploy|--verify].')
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
const directory = operationDirectory('download-vpn-', root)
let sequence = 0
function command(binary: string, args: string[], input?: string, sensitive = false) {
  const result = spawnSync(binary, args, {
    input,
    encoding: 'utf8',
    cwd: binary === 'pulumi' ? resolve(root, 'infra/cloudlab') : root,
    timeout: 90000,
    maxBuffer: 4 * 1024 ** 2,
  })
  writeFileSync(
    resolve(directory, `${sequence}.stdout`),
    sensitive
      ? JSON.stringify({
          bytes: result.stdout?.length,
          sha256: createHash('sha256')
            .update(result.stdout ?? '')
            .digest('hex'),
        })
      : (result.stdout ?? ''),
    { mode: 0o600 },
  )
  writeFileSync(resolve(directory, `${sequence}.stderr`), result.stderr ?? '', { mode: 0o600 })
  sequence++
  if (result.error || result.status !== 0)
    throw new Error(`VPN operation failed; protected diagnostics: ${directory}`)
  return result.stdout
}
const kubeconfig = privateFile(resolve(privateDir, 'kubeconfig'), root)
const k = (args: string[], input?: string, sensitive = false) =>
  command(
    'kubectl',
    ['--kubeconfig', kubeconfig, '--request-timeout=20s', ...args],
    input,
    sensitive,
  )
const read = (name: string) =>
  JSON.parse(readFileSync(privateFile(resolve(privateDir, name), root), 'utf8'))
assertKubeconfigBinding(
  JSON.parse(k(['config', 'view', '-o', 'json'])),
  read('foundation-review.json').clusterId,
  settings.oci.operatorProfile,
)
const identity = read('download-vpn-identity-review.json')
if (
  identity.distinctNamedDevicesVerified !== true ||
  Date.parse(read('recovery-review.json').reviewedAt) < Date.parse(identity.reviewedAt)
)
  throw new Error('Externally restore the distinct encrypted VPN credentials before deployment.')
const credentials = z
  .object({
    qbittorrent: airvpnProfileSchema,
    weaver: airvpnProfileSchema,
    proxyPassword: z.string().min(32),
    deviceNames: z.object({
      qbittorrent: z.literal('cloudlab-qbittorrent'),
      weaver: z.literal('cloudlab-weaver'),
    }),
  })
  .parse(
    JSON.parse(
      command(
        'pulumi',
        [
          'config',
          'get',
          'cloudlab:downloadVpn',
          '--stack',
          'dev',
          '--config-file',
          resolve(privateDir, 'Pulumi.cloudlab.dev.yaml'),
        ],
        undefined,
        true,
      ),
    ),
  )
if (credentials.qbittorrent.privateKey === credentials.weaver.privateKey)
  throw new Error('The download applications must have distinct AirVPN device keys.')
const nodes = JSON.parse(k(['get', 'nodes', '-o', 'json'])).items
if (
  nodes.length !== 1 ||
  nodes[0].status.nodeInfo.architecture !== 'arm64' ||
  !nodes[0].status.conditions.some(
    (item: { type: string; status: string }) => item.type === 'Ready' && item.status === 'True',
  )
)
  throw new Error('Only the existing single Ready ARM64 worker is allowed.')
const api = JSON.parse(k(['get', 'service', 'kubernetes', '-n', 'default', '-o', 'json']))
const endpoints = JSON.parse(k(['get', 'endpoints', 'kubernetes', '-n', 'default', '-o', 'json']))
const apiIps = z
  .array(z.ipv4())
  .parse([
    api.spec.clusterIP,
    ...endpoints.subsets.flatMap((item: { addresses: Array<{ ip: string }> }) =>
      item.addresses.map((a) => a.ip),
    ),
  ])
const image = z
  .object({ version: z.literal('1.14.4'), image: z.string() })
  .parse(
    JSON.parse(readFileSync(resolve(root, 'kubernetes/gitops/media-images.json'), 'utf8')).singBox,
  )
const config = singBoxConfig(credentials.qbittorrent, credentials.proxyPassword)
const secret = {
  apiVersion: 'v1',
  kind: 'Secret',
  metadata: { name: VPN_RUNTIME_SECRET, namespace: 'media' },
  type: 'Opaque',
  data: { 'config.json': Buffer.from(JSON.stringify(config)).toString('base64') },
}
const resources: Array<{
  apiVersion: string
  kind: string
  metadata: { name: string; namespace: string }
  [key: string]: unknown
}> = vpnGatewayResources(image.image, credentials.qbittorrent)
const clientPolicies = [
  downloadClientPolicy('qbittorrent', apiIps, credentials.qbittorrent),
  downloadClientPolicy('weaver', apiIps, credentials.weaver),
]
function create(resource: {
  kind: string
  metadata: { name: string; namespace: string }
  data?: Record<string, string>
  [key: string]: unknown
}) {
  const kind =
    resource.kind === 'NetworkPolicy' ? 'networkpolicy.crd.projectcalico.org' : resource.kind
  const current = k(
    ['get', kind, resource.metadata.name, '-n', 'media', '--ignore-not-found', '-o', 'json'],
    undefined,
    resource.kind === 'Secret',
  )
  if (current.trim()) {
    const live = JSON.parse(current)
    if (resource.kind === 'Secret' && live.data?.['config.json'] !== resource.data?.['config.json'])
      throw new Error('Existing VPN Secret differs; no silent key rotation.')
    if (
      resource.kind === 'Pod' &&
      (live.spec.containers[0].image !== image.image || live.status.phase !== 'Running')
    )
      throw new Error('Existing VPN Pod needs separately reviewed recovery.')
    if (resource.kind === 'NetworkPolicy') {
      const expected = z.object({ spec: z.record(z.string(), z.unknown()) }).parse(resource)
      if (
        Object.entries(expected.spec).some(
          ([name, value]) => !isDeepStrictEqual(live.spec?.[name], value),
        )
      )
        throw new Error('Existing VPN policy differs; inspect before replacing.')
    }
    return
  }
  if (mode === '--verify')
    throw new Error('A qualified VPN resource is missing; no automatic recreation.')
  k(['create', '--dry-run=server', '-f', '-'], JSON.stringify(resource))
  if (mode === '--deploy') k(['create', '-f', '-'], JSON.stringify(resource))
}
create(secret)
for (const resource of resources) create(resource)
for (const policy of clientPolicies) {
  if (mode === '--verify') {
    create(policy)
  } else {
    k(['apply', '--dry-run=server', '-f', '-'], JSON.stringify(policy))
    if (mode === '--deploy') k(['apply', '-f', '-'], JSON.stringify(policy))
  }
}
if (mode === '--dry-run') {
  console.log('VPN resources server-admitted; no VPN Pod, Secret or policy created.')
  process.exit(0)
}
k(['wait', '--for=condition=Ready', `pod/${VPN_GATEWAY}`, '-n', 'media', '--timeout=60s'])
const pod = JSON.parse(k(['get', 'pod', VPN_GATEWAY, '-n', 'media', '-o', 'json']))
const service = JSON.parse(k(['get', 'service', VPN_GATEWAY, '-n', 'media', '-o', 'json']))
const expectedSelector = { 'cloudlab-vpn': 'gateway' }
if (
  service.spec.type !== 'ClusterIP' ||
  service.spec.externalIPs?.length ||
  !isDeepStrictEqual(service.spec.selector, expectedSelector) ||
  pod.spec.hostNetwork ||
  pod.spec.automountServiceAccountToken !== false ||
  pod.spec.securityContext.runAsNonRoot !== true ||
  pod.spec.containers[0].securityContext.allowPrivilegeEscalation !== false ||
  !isDeepStrictEqual(pod.spec.containers[0].securityContext.capabilities, { drop: ['ALL'] })
)
  throw new Error('Actual VPN isolation differs from the admitted shape.')
k([
  'exec',
  VPN_GATEWAY,
  '-n',
  'media',
  '--',
  '/usr/local/bin/sing-box',
  'check',
  '-c',
  '/config/config.json',
])
const previous = existsSync(resolve(privateDir, 'download-vpn-review.json'))
  ? read('download-vpn-review.json')
  : {}
const configSha256 = createHash('sha256').update(JSON.stringify(config)).digest('hex')
const credentialSha256 = createHash('sha256').update(JSON.stringify(credentials)).digest('hex')
const sameInstance =
  previous.gatewayPodUid === pod.metadata.uid &&
  previous.configSha256 === configSha256 &&
  previous.credentialSha256 === credentialSha256
writeFileSync(
  resolve(privateDir, 'download-vpn-review.json'),
  JSON.stringify(
    {
      ...previous,
      reviewedAt: new Date().toISOString(),
      gatewayPodUid: pod.metadata.uid,
      gatewayPodIp: pod.status.podIP,
      proxyServiceIp: service.spec.clusterIP,
      image: image.image,
      distinctNamedDevices: credentials.deviceNames,
      gatewayConfigValidated: true,
      clientConfigurationVerified: sameInstance && previous.clientConfigurationVerified === true,
      configSha256,
      credentialSha256,
      vpnTrafficVerified: sameInstance && previous.vpnTrafficVerified === true,
      diagnostics: directory,
      platformVerified: false,
    },
    null,
    2,
  ),
  { mode: 0o600 },
)
console.log(
  'Unprivileged private VPN gateway and client egress policies deployed; tunnel/client acceptance remains separate.',
)
