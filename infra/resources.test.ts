import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { resolve } from 'node:path'
import * as oci from '@pulumi/oci'
import * as pulumi from '@pulumi/pulumi'
import { createOperatorIdentity } from './bootstrap/resources.js'
import { createOciFoundation, createStorage } from './cloudlab/resources.js'
import { verifyGuardrailsPreview } from './guardrails/preview.js'
import { createGuardrails } from './guardrails/resources.js'
import { validateBoxPrice } from './shared/hetzner-price.js'
import { verifyPreview } from './shared/preview.js'
import { loadSettings } from './shared/settings.js'

const registered: Array<{ type: string; inputs: Record<string, unknown> }> = []
pulumi.runtime.setMocks(
  {
    newResource(args) {
      registered.push({ type: args.type, inputs: args.inputs })
      return {
        id: args.type === 'hcloud:index/storageBox:StorageBox' ? '1333' : `test-${args.name}`,
        state: {
          ...args.inputs,
          ...(args.type === 'oci:Identity/domainsUser:DomainsUser'
            ? { ocid: 'ocid1.user.oc1..test' }
            : {}),
          ...(args.type === 'oci:Identity/domainsGroup:DomainsGroup'
            ? { ocid: 'ocid1.group.oc1..test' }
            : {}),
          ...(args.type === 'oci:ContainerEngine/nodePool:NodePool'
            ? { nodes: [{ state: 'ACTIVE' }] }
            : {}),
          ...(args.type === 'random:index/randomPassword:RandomPassword'
            ? { result: 'TEST-ONLY-NOT-A-CREDENTIAL' }
            : {}),
        },
      }
    },
    call(args) {
      if (args.token !== 'oci:Core/getServices:getServices')
        throw new Error(`Unexpected SDK invoke: ${args.token}`)
      return {
        services: [
          {
            id: 'ocid1.service.oc1..test',
            name: 'All FRA Services In Oracle Services Network',
            cidrBlock: 'all-fra-services-in-oracle-services-network',
          },
        ],
      }
    },
  },
  'cloudlab',
  'test',
  false,
)

test('identity bootstrap creates an API-only operator without workload or administrative grants', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  })
  const first = registered.length
  const provider = new oci.Provider('bootstrap-test', { region: 'eu-frankfurt-1' })
  const identity = createOperatorIdentity(
    'https://example.identity.oraclecloud.com',
    publicKey,
    provider,
    'operator@example.test',
  )
  await new Promise<void>((resolve) => {
    pulumi.all([identity.user.ocid, identity.group.ocid, identity.key.id]).apply(() => resolve())
  })
  const resources = registered.slice(first)
  const user = resources.find(
    (resource) => resource.type === 'oci:Identity/domainsUser:DomainsUser',
  )
  const group = resources.find(
    (resource) => resource.type === 'oci:Identity/domainsGroup:DomainsGroup',
  )
  const key = resources.find(
    (resource) => resource.type === 'oci:Identity/domainsApiKey:DomainsApiKey',
  )
  expect(user?.inputs.urnietfparamsscimschemasoracleidcsextensioncapabilitiesUser).toMatchObject({
    canUseApiKeys: true,
    canUseConsole: false,
    canUseConsolePassword: false,
    canUseAuthTokens: false,
    canUseCustomerSecretKeys: false,
    canUseSmtpCredentials: false,
  })
  expect(user?.inputs.roles).toBeUndefined()
  expect(user?.inputs.emails).toEqual([
    { value: 'operator@example.test', primary: true, type: 'work' },
    { value: 'operator@example.test', primary: false, type: 'recovery' },
  ])
  expect(group?.inputs.attributeSets).toEqual(['default', 'request'])
  expect(group?.inputs.attributes).toBe('members')
  expect(group?.inputs.members).toEqual([{ type: 'User', value: 'test-cloudlab-operator' }])
  expect(key?.inputs.user).toEqual({
    value: 'test-cloudlab-operator',
    ocid: 'ocid1.user.oc1..test',
  })
  expect(key?.inputs.key).toBe(publicKey.trim())
  const count = registered.length
  expect(() =>
    createOperatorIdentity(
      'https://example.identity.oraclecloud.com',
      privateKey,
      provider,
      'operator@example.test',
    ),
  ).toThrow('public SPKI')
  expect(() =>
    createOperatorIdentity(
      'https://example.identity.oraclecloud.com',
      publicKey + privateKey,
      provider,
      'operator@example.test',
    ),
  ).toThrow('canonical public key')
  expect(registered.length).toBe(count)
  expect(
    resources.some((resource) => /Policy|Compartment|Cluster|StorageBox/.test(resource.type)),
  ).toBe(false)
})

test('SDK resource graph explicitly bounds Basic/A1/storage and scopes administrative quotas', async () => {
  const settings = loadSettings(resolve(__dirname, '../config.example.json'))
  const provider = new oci.Provider('test-only', { region: settings.oci.region })
  const guardrails = createGuardrails(settings, provider)
  const foundation = createOciFoundation(settings, guardrails.compartment.id, provider)
  await new Promise<void>((resolve) => {
    pulumi
      .all([
        guardrails.alert.id,
        guardrails.quotas.id,
        foundation.nodePool.id,
        foundation.configVolume.id,
      ])
      .apply(() => resolve())
  })
  const inputs = (type: string) => {
    const resource = registered.find((entry) => entry.type === type)
    if (!resource) throw new Error(`Missing mocked resource: ${type}`)
    return resource.inputs
  }
  expect(inputs('oci:ContainerEngine/cluster:Cluster').type).toBe('BASIC_CLUSTER')
  expect(inputs('oci:ContainerEngine/nodePool:NodePool').nodeShape).toBe('VM.Standard.A1.Flex')
  expect(inputs('oci:ContainerEngine/nodePool:NodePool').nodeConfigDetails).toMatchObject({
    size: 1,
    isPvEncryptionInTransitEnabled: true,
    nodePoolPodNetworkOptionDetails: { maxPodsPerNode: 31, cniType: 'OCI_VCN_IP_NATIVE' },
  })
  expect(inputs('oci:Core/volume:Volume')).toMatchObject({
    sizeInGbs: '50',
    vpusPerGb: '10',
    isAutoTuneEnabled: false,
  })
  expect(inputs('oci:Limits/quota:Quota').compartmentId).toBe(settings.oci.tenancyOcid)
  expect(inputs('oci:Budget/rule:Rule')).toMatchObject({
    threshold: 0.01,
    thresholdType: 'ABSOLUTE',
  })
  const serviceRule = registered.find(
    (entry) =>
      entry.type === 'oci:Core/networkSecurityGroupSecurityRule:NetworkSecurityGroupSecurityRule' &&
      entry.inputs.destinationType === 'SERVICE_CIDR_BLOCK',
  )
  expect(serviceRule?.inputs).toMatchObject({
    networkSecurityGroupId: 'test-cloudlab-api',
    direction: 'EGRESS',
    protocol: '6',
    stateless: false,
    destination: 'all-fra-services-in-oracle-services-network',
    tcpOptions: { destinationPortRange: { min: 443, max: 443 } },
  })
  const apiPathMtuRule = registered.find(
    (entry) =>
      entry.type === 'oci:Core/networkSecurityGroupSecurityRule:NetworkSecurityGroupSecurityRule' &&
      entry.inputs.networkSecurityGroupId === 'test-cloudlab-api' &&
      entry.inputs.protocol === '1',
  )
  expect(apiPathMtuRule?.inputs).toMatchObject({
    direction: 'INGRESS',
    source: '10.42.1.0/24',
    sourceType: 'CIDR_BLOCK',
    stateless: false,
    icmpOptions: { type: 3, code: 4 },
  })
  expect(registered.some((entry) => entry.type.startsWith('hcloud:'))).toBe(false)
  const storageSettings = {
    enabled: true,
    stage: 'activate',
    mode: 'create',
    ownershipVerified: true,
    purchaseApproved: true,
    location: 'fsn1',
    maxMonthlyGrossEur: '3.8720',
    snapshots: 0,
  } as const
  const storage = createStorage(
    storageSettings,
    foundation.nodePool,
    pulumi.secret('TEST-ONLY'),
    undefined,
    (_token, config) =>
      validateBoxPrice(
        {
          name: 'bx11',
          size: 1099511627776,
          deprecation: null,
          prices: [
            {
              location: 'fsn1',
              price_monthly: { gross: '3.8720', net: '3.2000' },
              setup_fee: { gross: '0.0000', net: '0.0000' },
            },
          ],
        },
        config,
      ),
  )
  await new Promise<void>((resolve) => {
    pulumi.all([storage.writer.id, storage.reader.id]).apply(() => resolve())
  })
  expect(inputs('hcloud:index/storageBox:StorageBox')).toMatchObject({
    storageBoxType: 'bx11',
    deleteProtection: true,
    location: 'fsn1',
  })
  const subaccounts = registered.filter(
    (entry) => entry.type === 'hcloud:index/storageBoxSubaccount:StorageBoxSubaccount',
  )
  expect(subaccounts).toHaveLength(2)
  expect(
    subaccounts.find((entry) => entry.inputs.description === 'cloudlab-media-reader')?.inputs,
  ).toMatchObject({
    homeDirectory: 'data/media',
    accessSettings: { readonly: true, sshEnabled: false },
  })
  expect(await pulumi.isSecret(storage.writerPassword)).toBe(true)
  const passwords = registered.filter(
    (entry) => entry.type === 'random:index/randomPassword:RandomPassword',
  )
  expect(passwords).toHaveLength(3)
  for (const password of passwords) {
    expect(password.inputs.special).toBe(true)
    for (const category of ['minLower', 'minUpper', 'minNumeric', 'minSpecial']) {
      expect(password.inputs[category]).toBeGreaterThanOrEqual(1)
    }
    expect(password.inputs.overrideSpecial).toMatch(/^[!#$%&()*+,\-./:;=?@^_{}~]+$/)
  }
})

test('guardrails preview checks the declared admin resources and ordered tenancy quotas', async () => {
  const settings = loadSettings(resolve(__dirname, '../config.example.json'))
  const start = registered.length
  const provider = new oci.Provider('admin-preview', {
    auth: settings.oci.adminAuth,
    region: settings.oci.region,
    configFileProfile: settings.oci.adminProfile,
  })
  const resources = createGuardrails(settings, provider)
  await new Promise<void>((resolve) => {
    pulumi.all(Object.values(resources).map((resource) => resource.id)).apply(() => resolve())
  })
  const steps = registered.slice(start).map(({ type, inputs }, sequence) => ({
    sequence,
    resourcePreEvent: {
      planning: true,
      metadata: {
        type,
        op: 'same',
        urn: `urn:pulumi:dev::cloudlab-guardrails::${type}::test-${sequence}`,
        new: { inputs, protect: true },
      },
    },
  }))
  const stream = (resources = steps) =>
    [...resources, { sequence: 99, summaryEvent: { maybeCorrupt: false } }]
      .map((e) => JSON.stringify(e))
      .join('\n')
  expect(verifyGuardrailsPreview(stream(), settings).events).toBe(steps.length + 1)
  expect(() => verifyPreview(stream(), settings)).toThrow('selected project')
  const quota = steps.find((s) => s.resourcePreEvent.metadata.type === 'oci:Limits/quota:Quota')
  if (!quota) throw new Error('Missing quota')
  expect(() => verifyGuardrailsPreview(stream(steps.filter((s) => s !== quota)), settings)).toThrow(
    'Incomplete',
  )
  const state = quota.resourcePreEvent.metadata.new
  state.protect = false
  expect(() => verifyGuardrailsPreview(stream(), settings)).toThrow('unprotected')
  state.protect = true
  const statements = state.inputs.statements
  if (!Array.isArray(statements)) throw new Error('Missing quota statements')
  state.inputs = { ...state.inputs, statements: [...statements].reverse() }
  expect(() => verifyGuardrailsPreview(stream(), settings)).toThrow('Quota statements')
})
