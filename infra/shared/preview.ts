import { z } from 'zod'
import { storage as capacity, oke, worker } from '../contract.json'
import { parsePreview } from './preview-events.js'
import {
  kubernetesVersion,
  previousKubernetesVersion,
  previousWorkerImageOcid,
  QualificationError,
  workerImageOcid,
  workerRelease,
} from './safety.js'
import { deploymentDomain, type Settings } from './settings.js'

const ociTypes = [
  'Core/vcn:Vcn',
  'Core/internetGateway:InternetGateway',
  'Core/natGateway:NatGateway',
  'Core/serviceGateway:ServiceGateway',
  'Core/routeTable:RouteTable',
  'Core/securityList:SecurityList',
  'Core/subnet:Subnet',
  'Core/networkSecurityGroup:NetworkSecurityGroup',
  'Core/networkSecurityGroupSecurityRule:NetworkSecurityGroupSecurityRule',
  'ContainerEngine/cluster:Cluster',
  'ContainerEngine/nodePool:NodePool',
  'Core/volume:Volume',
].map((type) => `oci:${type}`)
const allowedTypes = new Set([
  ...ociTypes,
  'pulumi:pulumi:Stack',
  'pulumi:pulumi:StackReference',
  'pulumi:providers:oci',
  'pulumi:providers:hcloud',
  'pulumi:providers:cloudflare',
  'pulumi:providers:random',
  'random:index/randomPassword:RandomPassword',
  'hcloud:index/storageBox:StorageBox',
  'hcloud:index/storageBoxSubaccount:StorageBoxSubaccount',
  'cloudflare:index/dnsRecord:DnsRecord',
])
const safeOps = new Set(['same', 'create', 'update', 'read', 'import'])
const persistentTypes = new Set([
  'oci:Core/volume:Volume',
  'oci:ContainerEngine/nodePool:NodePool',
  'oci:ContainerEngine/cluster:Cluster',
  'hcloud:index/storageBox:StorageBox',
  'hcloud:index/storageBoxSubaccount:StorageBoxSubaccount',
])

export function verifyPreview(jsonLines: string, settings: Settings) {
  return verifyWorkload(parsePreview(jsonLines, 'cloudlab'), settings)
}

export function verifyControlPlaneUpgradePreview(jsonLines: string, settings: Settings) {
  const preview = parsePreview(jsonLines, 'cloudlab')
  let upgrades = 0
  for (const metadata of preview.steps) {
    if (['same', 'read'].includes(metadata.op)) continue
    if (
      metadata.type !== 'oci:ContainerEngine/cluster:Cluster' ||
      metadata.op !== 'update' ||
      !metadata.old ||
      !metadata.new ||
      metadata.old.protect !== true ||
      metadata.new.protect !== true ||
      metadata.old.inputs.kubernetesVersion !== previousKubernetesVersion ||
      metadata.new.inputs.kubernetesVersion !== kubernetesVersion ||
      metadata.diffs?.length !== 1 ||
      metadata.diffs[0] !== 'kubernetesVersion'
    )
      throw new QualificationError(['Control-plane preview contains another or unexpected change.'])
    upgrades++
  }
  if (upgrades !== 1)
    throw new QualificationError(['Control-plane preview must contain exactly one version update.'])
  return verifyWorkload(preview, settings, 'control-plane')
}

export function verifyWorkerUpgradePreview(jsonLines: string, settings: Settings, imageId: string) {
  const preview = parsePreview(jsonLines, 'cloudlab')
  let upgrades = 0
  for (const metadata of preview.steps) {
    if (['same', 'read'].includes(metadata.op)) continue
    const oldSource = z
      .object({ imageId: z.string() })
      .safeParse(metadata.old?.inputs.nodeSourceDetails)
    const newSource = z
      .object({ imageId: z.string() })
      .safeParse(metadata.new?.inputs.nodeSourceDetails)
    if (
      metadata.type !== 'oci:ContainerEngine/nodePool:NodePool' ||
      metadata.op !== 'update' ||
      !metadata.old ||
      !metadata.new ||
      metadata.old.protect !== true ||
      metadata.new.protect !== true ||
      metadata.old.inputs.kubernetesVersion !== previousKubernetesVersion ||
      metadata.new.inputs.kubernetesVersion !== kubernetesVersion ||
      !oldSource.success ||
      oldSource.data.imageId !== previousWorkerImageOcid ||
      !newSource.success ||
      newSource.data.imageId !== imageId ||
      imageId !== workerImageOcid ||
      metadata.diffs?.length !== 2 ||
      !metadata.diffs.includes('kubernetesVersion') ||
      !metadata.diffs.includes('nodeSourceDetails')
    )
      throw new QualificationError(['Worker preview contains another or unexpected change.'])
    upgrades++
  }
  if (upgrades !== 1)
    throw new QualificationError(['Worker preview must contain exactly one node-pool update.'])
  return verifyWorkload(preview, settings, 'worker')
}

const retainedTypes = new Set([
  'oci:Core/volume:Volume',
  'hcloud:index/storageBox:StorageBox',
  'hcloud:index/storageBoxSubaccount:StorageBoxSubaccount',
])

function verifyWorkload(
  { events, steps }: ReturnType<typeof parsePreview>,
  settings: Settings,
  upgrade?: 'control-plane' | 'worker',
) {
  const { version: workerVersion, image: workerImage } = workerRelease(upgrade)
  let clusters = 0
  const subaccounts = new Set<string>()
  let ociChanges = false
  let boxCreation = false
  let boxes = 0
  let nodePools = 0
  let configGb = 0
  for (const metadata of steps) {
    const { type, op } = metadata
    if (!allowedTypes.has(type) || !safeOps.has(op)) {
      throw new QualificationError(['Unapproved resource or destructive/replacement operation.'])
    }
    if (!metadata.new) throw new QualificationError(['Preview lacks new resource inputs.'])
    if (persistentTypes.has(type) && metadata.new.protect !== true) {
      throw new QualificationError(['Persistent resources must retain Pulumi protection.'])
    }
    if (retainedTypes.has(type) && metadata.new.retainOnDelete !== true) {
      throw new QualificationError(['Persistent storage must retain its retainOnDelete safeguard.'])
    }
    const input = metadata.new.inputs
    if (
      type.startsWith('hcloud:') &&
      op === 'update' &&
      metadata.diffs?.some((key) => key === 'password' || key === 'sshKeys')
    ) {
      throw new QualificationError([
        'Credential/key rotation requires a coordinated separate change.',
      ])
    }
    if (
      op === 'update' &&
      (type === 'oci:Core/volume:Volume' || type === 'hcloud:index/storageBox:StorageBox')
    ) {
      const keys =
        type === 'oci:Core/volume:Volume'
          ? ['sizeInGbs', 'isAutoTuneEnabled']
          : ['storageBoxType', 'location']
      // The one approved performance change is the in-place Lower Cost (0) -> Balanced (10 VPU/GB)
      // upgrade of the retained config volume; size and tuning stay fixed.
      const approvedUpgrade =
        type !== 'oci:Core/volume:Volume' ||
        metadata.old?.inputs.vpusPerGb === input.vpusPerGb ||
        (metadata.old?.inputs.vpusPerGb === '0' && input.vpusPerGb === String(capacity.vpusPerGb))
      if (
        !metadata.old ||
        !approvedUpgrade ||
        keys.some((key) => metadata.old?.inputs[key] !== input[key])
      ) {
        throw new QualificationError([
          'Storage size/performance/location changes need separate review, not a routine update.',
        ])
      }
    }
    if (type.startsWith('oci:') && ['create', 'update', 'import'].includes(op)) ociChanges = true
    if (type === 'pulumi:providers:oci' && input.region !== settings.oci.region) {
      throw new QualificationError(['OCI provider region is outside the qualified scope.'])
    }
    if (op === 'update' && !upgrade) {
      const cluster = type === 'oci:ContainerEngine/cluster:Cluster'
      const pool = type === 'oci:ContainerEngine/nodePool:NodePool'
      if (
        (cluster || pool) &&
        (metadata.old?.inputs.kubernetesVersion !== input.kubernetesVersion ||
          (pool &&
            !z
              .object({ imageId: z.literal(workerImageOcid) })
              .safeParse(metadata.old?.inputs.nodeSourceDetails).success))
      ) {
        throw new QualificationError([
          'Version and worker image changes require the staged upgrade checker.',
        ])
      }
    }
    if (type === 'oci:ContainerEngine/cluster:Cluster') {
      clusters++
      z.object({
        type: z.literal(oke.type),
        kubernetesVersion: z.literal(kubernetesVersion),
      }).parse(input)
    }
    if (type === 'oci:ContainerEngine/nodePool:NodePool') {
      nodePools++
      z.object({
        nodeShape: z.literal(worker.shape),
        kubernetesVersion: z.literal(workerVersion),
        nodeShapeConfig: z.object({
          ocpus: z.literal(settings.oci.workerOcpus),
          memoryInGbs: z.literal(settings.oci.workerMemoryGb),
        }),
        nodeConfigDetails: z.object({ size: z.literal(settings.oci.workerCount) }),
        nodeSourceDetails: z.object({
          bootVolumeSizeInGbs: z.literal(String(settings.oci.workerBootGb ?? worker.defaultBootGb)),
          imageId: z.literal(workerImage),
          sourceType: z.literal('IMAGE'),
        }),
        nodePoolCyclingDetails: z.undefined().optional(),
      }).parse(input)
    }
    if (type === 'oci:Core/volume:Volume') {
      z.object({
        sizeInGbs: z.literal(String(capacity.configGb)),
        vpusPerGb: z.union([z.literal('0'), z.literal(String(capacity.vpusPerGb))]),
        isAutoTuneEnabled: z.literal(false),
      }).parse(input)
      configGb += capacity.configGb
    }
    if (type === 'hcloud:index/storageBox:StorageBox') {
      boxes++
      boxCreation ||= op === 'create'
      if (!settings.storage.enabled) throw new QualificationError(['Storage is not activated.'])
      if (op === 'import' && settings.storage.mode !== 'adopt') {
        throw new QualificationError(['Box import requires adoption mode.'])
      }
      if (
        op === 'create' &&
        (settings.storage.mode !== 'create' ||
          !settings.storage.purchaseApproved ||
          settings.storage.stage !== 'activate' ||
          settings.oci.workerCount !== 1)
      ) {
        throw new QualificationError([
          'Box creation requires authorized create mode, the activation stage and a viable running worker.',
        ])
      }
      z.object({
        storageBoxType: z.literal('bx11'),
        location: z.literal(settings.storage.location),
        deleteProtection: z.literal(true),
      }).parse(input)
    }
    if (type === 'hcloud:index/storageBoxSubaccount:StorageBoxSubaccount') {
      if (!settings.storage.enabled) throw new QualificationError(['Storage is not activated.'])
      if (typeof input.description !== 'string' || subaccounts.has(input.description)) {
        throw new QualificationError(['Only one of each media subaccount is permitted.'])
      }
      subaccounts.add(input.description)
      const reader = input.description === 'cloudlab-media-reader'
      if (!reader && input.description !== 'cloudlab-media-writer') {
        throw new QualificationError([
          'Only the dedicated media reader/writer subaccounts are approved.',
        ])
      }
      z.object({
        homeDirectory: z.literal(reader ? 'data/media' : 'data'),
        accessSettings: z.object({
          readonly: z.literal(reader),
          sambaEnabled: z.literal(true),
          sshEnabled: z.literal(false),
          webdavEnabled: z.literal(false),
          reachableExternally: z.literal(true),
        }),
      }).parse(input)
    }
    if (type === 'cloudflare:index/dnsRecord:DnsRecord') {
      if (!settings.dns.enabled) throw new QualificationError(['DNS is not activated.'])
      if (op !== 'same' && settings.oci.workerCount !== 1) {
        throw new QualificationError([
          'Publish/change media DNS only with a running verified worker.',
        ])
      }
      z.object({
        proxied: z.literal(false),
        name: z.enum(
          settings.dns.hostnames.map((host) => `${host}.${deploymentDomain(settings)}`) as [
            string,
            ...string[],
          ],
        ),
        type: z.literal('A'),
        zoneId: z.literal(settings.dns.zoneId),
        content: z.literal(settings.dns.nlbIpv4),
      }).parse(input)
    }
  }
  if (clusters > 1 || boxes > 1 || nodePools > 1 || configGb > capacity.configGb) {
    throw new QualificationError([
      'Preview exceeds the initial one-cluster/one-Box/one-worker/one-config-volume allocation.',
    ])
  }
  if (boxCreation && ociChanges) {
    throw new QualificationError([
      'Do not buy BX11 in a preview that also changes OCI; verify OCI viability first.',
    ])
  }
  return { events }
}
