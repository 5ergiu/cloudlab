import { resolve } from 'node:path'
import * as cloudflare from '@pulumi/cloudflare'
import * as oci from '@pulumi/oci'
import * as pulumi from '@pulumi/pulumi'
import { ociProviderArgs, privateFile, verifyRuntime } from '../shared/runtime.js'
import { deploymentDomain, loadSettings, ocid } from '../shared/settings.js'
import { createOciFoundation, createStorage } from './resources.js'

const config = new pulumi.Config('cloudlab')
const repoRoot = resolve(__dirname, '../..')
const settings = loadSettings(privateFile(config.require('settingsFile'), repoRoot))
verifyRuntime(settings, 'cloudlab', repoRoot)
const provider = new oci.Provider(
  'cloudlab-operator',
  ociProviderArgs(settings, 'cloudlab', repoRoot),
)
const guardrails = new pulumi.StackReference(settings.oci.guardrailsStack)
const compartment = pulumi
  .all([
    guardrails.requireOutput('compartmentId'),
    guardrails.requireOutput('region'),
    guardrails.requireOutput('availabilityDomain'),
  ])
  .apply(([id, region, ad]) => {
    if (region !== settings.oci.region || ad !== settings.oci.availabilityDomain) {
      throw new Error('Guardrail stack region/AD differs from the audited cloudlab scope.')
    }
    return ocid('compartment').parse(id)
  })
const foundation = createOciFoundation(settings, compartment, provider)
const storage = settings.storage.enabled
  ? createStorage(
      settings.storage,
      foundation.nodePool,
      config.requireSecret('hetznerToken'),
      settings.storage.mode === 'adopt' ? config.requireSecret('existingBoxPassword') : undefined,
    )
  : undefined
if (settings.dns.enabled) {
  const dnsProvider = new cloudflare.Provider('cloudlab-dns', {
    apiToken: config.requireSecret('cloudflareToken'),
  })
  // Only Plex is public. Admin hosts are exposed only through Tailscale.
  for (const hostname of settings.dns.hostnames.filter((hostname) => hostname === 'plex')) {
    new cloudflare.DnsRecord(
      hostname,
      {
        zoneId: settings.dns.zoneId,
        name: `${hostname}.${deploymentDomain(settings)}`,
        type: 'A',
        content: settings.dns.nlbIpv4,
        proxied: false,
        ttl: 300,
      },
      { provider: dnsProvider, protect: true },
    )
  }
}

export const clusterId = foundation.cluster.id
export const nodePoolId = foundation.nodePool.id
export const configVolumeId = foundation.configVolume.id
export const publicSubnetId = foundation.publicSubnet.id
export const workerSubnetId = foundation.workerSubnet.id
export const podSubnetId = foundation.podSubnet.id
export const nlbNsgId = foundation.nlbNsg.id
export const boxServer = storage?.box.server
export const writerUsername = storage?.writer.username
export const readerUsername = storage?.reader.username
export const boxRootPassword = storage?.rootPassword
export const writerPassword = storage?.writerPassword
export const readerPassword = storage?.readerPassword
