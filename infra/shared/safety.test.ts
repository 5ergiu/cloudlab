import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { runtime } from '@pulumi/pulumi'
import { verifyBootstrapPreview } from '../bootstrap/preview.js'
import { numericBoxId } from '../cloudlab/resources.js'
import { validateBoxPrice } from './hetzner-price.js'
import {
  verifyControlPlaneUpgradePreview,
  verifyPreview,
  verifyWorkerUpgradePreview,
} from './preview.js'
import { isWithin } from './runtime.js'
import {
  previousWorkerImageOcid,
  qualificationFailures,
  quotaStatements,
  storageEnvelope,
  upgradeStage,
  workerImageOcid,
} from './safety.js'
import { loadSettings, settingsSchema } from './settings.js'
import { reviewedWorkerImage } from './worker-preview.js'

const examplePath = resolve(__dirname, '../../config.example.json')
const root = resolve(__dirname, '../..')
const now = new Date('2026-11-13T12:00:00Z')
const fixture = () => loadSettings(examplePath)
const enabledStorage = () =>
  settingsSchema.shape.storage.parse({
    enabled: true,
    stage: 'activate',
    mode: 'create',
    ownershipVerified: true,
    purchaseApproved: true,
    location: 'fsn1',
    maxMonthlyGrossEur: '3.8720',
    snapshots: 0,
  })
const priceFixture = () => ({
  name: 'bx11',
  size: 1099511627776,
  deprecation: null,
  prices: [
    {
      location: 'fsn1',
      price_monthly: { net: '3.2000', gross: '3.8720' },
      setup_fee: { net: '0.0000', gross: '0.0000' },
    },
  ],
})
const event = (
  sequence: number,
  type: string,
  op: string,
  inputs: Record<string, unknown>,
  protect = true,
  project = 'cloudlab',
) =>
  JSON.stringify({
    sequence,
    resourcePreEvent: {
      planning: true,
      metadata: {
        type,
        op,
        urn: `urn:pulumi:dev::${project}::${type}::test-${sequence}`,
        new: { inputs, protect, retainOnDelete: true },
      },
    },
  })
const summary = JSON.stringify({ sequence: 99, summaryEvent: { maybeCorrupt: false } })

describe('qualified envelopes', () => {
  test('only the known control-plane upgrade stage is accepted', () => {
    expect(upgradeStage(undefined)).toBeUndefined()
    expect(upgradeStage('control-plane')).toBe('control-plane')
    expect(() => upgradeStage('worker')).toThrow()
  })
  test('worker image review requires a fresh, intact catalog for the pinned version', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'cloudlab-worker-preview-'))
    try {
      const catalogPath = resolve(dir, 'catalog.json')
      const reviewPath = resolve(dir, 'review.json')
      const sourceName = 'Oracle-Linux-9.8-aarch64-2026.10.16-0-OKE-1.37.1-2067'
      const catalog = JSON.stringify({
        data: {
          sources: [{ 'source-name': sourceName, 'source-type': 'IMAGE', 'image-id': 'image' }],
        },
      })
      writeFileSync(catalogPath, catalog, { mode: 0o600 })
      const review = {
        reviewedAt: new Date().toISOString(),
        region: 'region',
        version: 'v1.37.1',
        sourceName,
        imageId: 'image',
        catalogFile: catalogPath,
        catalogSha256: createHash('sha256').update(catalog).digest('hex'),
      }
      writeFileSync(reviewPath, JSON.stringify(review), { mode: 0o600 })
      expect(reviewedWorkerImage(reviewPath, 'region', root)).toBe('image')
      expect(() => reviewedWorkerImage(reviewPath, 'other', root)).toThrow()
      writeFileSync(catalogPath, `${catalog} `)
      expect(() => reviewedWorkerImage(reviewPath, 'region', root)).toThrow()
    } finally {
      rmSync(dir, { recursive: true })
    }
  })
  test('control-plane preview allows only the intended protected version update', () => {
    const update = {
      sequence: 1,
      resourcePreEvent: {
        planning: true,
        metadata: {
          type: 'oci:ContainerEngine/cluster:Cluster',
          op: 'update',
          urn: 'urn:pulumi:dev::cloudlab::oci:ContainerEngine/cluster:Cluster::test',
          diffs: ['kubernetesVersion'],
          old: { inputs: { type: 'BASIC_CLUSTER', kubernetesVersion: 'v1.36.4' }, protect: true },
          new: { inputs: { type: 'BASIC_CLUSTER', kubernetesVersion: 'v1.37.1' }, protect: true },
        },
      },
    }
    const candidate = `${JSON.stringify(update)}\n${summary}`
    expect(verifyControlPlaneUpgradePreview(candidate, fixture()).events).toBe(2)
    expect(() => verifyPreview(candidate, fixture())).toThrow('staged upgrade')
    const downgrade = structuredClone(update)
    downgrade.resourcePreEvent.metadata.old.inputs.kubernetesVersion = 'v1.37.1'
    downgrade.resourcePreEvent.metadata.new.inputs.kubernetesVersion = 'v1.36.4'
    expect(() =>
      verifyControlPlaneUpgradePreview(`${JSON.stringify(downgrade)}\n${summary}`, fixture()),
    ).toThrow()
    update.resourcePreEvent.metadata.diffs.push('other')
    expect(() =>
      verifyControlPlaneUpgradePreview(`${JSON.stringify(update)}\n${summary}`, fixture()),
    ).toThrow()
  })
  test('worker preview permits only the reviewed pool version and image update', () => {
    const settings = fixture()
    const inputs = {
      nodeShape: 'VM.Standard.A1.Flex',
      kubernetesVersion: 'v1.37.1',
      nodeShapeConfig: {
        ocpus: settings.oci.workerOcpus,
        memoryInGbs: settings.oci.workerMemoryGb,
      },
      nodeConfigDetails: { size: settings.oci.workerCount },
      nodeSourceDetails: {
        sourceType: 'IMAGE',
        bootVolumeSizeInGbs: '50',
        imageId: workerImageOcid,
      },
    }
    const update = {
      sequence: 1,
      resourcePreEvent: {
        planning: true,
        metadata: {
          type: 'oci:ContainerEngine/nodePool:NodePool',
          op: 'update',
          urn: 'urn:pulumi:dev::cloudlab::oci:ContainerEngine/nodePool:NodePool::test',
          diffs: ['kubernetesVersion', 'nodeSourceDetails'],
          old: {
            inputs: {
              ...inputs,
              kubernetesVersion: 'v1.36.4',
              nodeSourceDetails: { ...inputs.nodeSourceDetails, imageId: previousWorkerImageOcid },
            },
            protect: true,
          },
          new: { inputs, protect: true },
        },
      },
    }
    const candidate = `${JSON.stringify(update)}\n${summary}`
    expect(verifyWorkerUpgradePreview(candidate, settings, workerImageOcid).events).toBe(2)
    expect(() => verifyPreview(candidate, settings)).toThrow('staged upgrade')
    // The newest reviewed catalog image must be the pinned image.
    expect(() => verifyWorkerUpgradePreview(candidate, settings, 'other-image')).toThrow()
    update.resourcePreEvent.metadata.diffs.push('nodeConfigDetails')
    expect(() =>
      verifyWorkerUpgradePreview(
        `${JSON.stringify(update)}\n${summary}`,
        settings,
        workerImageOcid,
      ),
    ).toThrow()
  })
  test('rejects unqualified deployment even with authenticated-looking profiles', () => {
    const failures = qualificationFailures(fixture(), 'cloudlab', now)
    expect(failures).toContain('Unqualified: balancedBootConfirmedFree.')
    expect(failures).toContain('OCI provisioning is not authorized.')
  })
  test('traffic pricing has no effect on provisioning with new or legacy settings', () => {
    const settings = fixture()
    expect(settings.evidence.networkPricingConfirmed).toBeUndefined()
    for (const role of ['guardrails', 'cloudlab'] as const) {
      const expected = qualificationFailures(settings, role, now)
      expect(expected.join(' ')).not.toContain('networkPricingConfirmed')
      for (const flag of [false, true]) {
        const legacy = settingsSchema.parse({
          ...settings,
          evidence: { ...settings.evidence, networkPricingConfirmed: flag },
        })
        expect(qualificationFailures(legacy, role, now)).toEqual(expected)
      }
    }
  })
  test('accepts reviewed boot charges only within the exact approved OCI ceiling', () => {
    const settings = fixture()
    Object.assign(settings.evidence, {
      reviewedAt: '2026-11-13T11:00:00Z',
      file: '/private/reviewed-evidence',
      sha256: '0'.repeat(64),
      paygAllowanceConfirmed: true,
      sharedAllowancesAudited: true,
      independentRecoveryVerified: true,
      ociCostEstimateVerified: true,
    })
    settings.authorization.administrativeChanges = true
    settings.ociCost = {
      maxMonthlyGrossEur: '0.7905',
      estimatedMonthlyGrossEur: '0.7905',
    }
    expect(qualificationFailures(settings, 'guardrails', now)).toEqual([])
    settings.ociCost.estimatedMonthlyGrossEur = '0.7906'
    expect(qualificationFailures(settings, 'guardrails', now)).toContain(
      'The gross monthly OCI estimate exceeds the explicitly approved ceiling.',
    )
    settings.ociCost.estimatedMonthlyGrossEur = '0.0000'
    expect(qualificationFailures(settings, 'guardrails', now)).toContain(
      'Unqualified: balancedBootConfirmedFree.',
    )
    settings.evidence.balancedBootConfirmedFree = true
    expect(qualificationFailures(settings, 'guardrails', now)).toEqual([])
    settings.ociCost.estimatedMonthlyGrossEur = null
    expect(qualificationFailures(settings, 'guardrails', now)).toContain(
      'A reviewed gross monthly OCI cost estimate, including boot performance, is required.',
    )
    settings.ociCost.estimatedMonthlyGrossEur = '0.7905'
    settings.evidence.ociCostEstimateVerified = false
    expect(qualificationFailures(settings, 'guardrails', now)).toContain(
      'Unqualified: ociCostEstimateVerified.',
    )
  })
  test('rejects 4/24 against the conservative tier but fits the confirmed PAYG meters', () => {
    const settings = fixture()
    settings.oci.workerOcpus = 4
    settings.oci.workerMemoryGb = 24
    expect(
      qualificationFailures(settings, 'cloudlab', now).some((value) => value.includes('744-hour')),
    ).toBe(true)
    settings.oci.allowanceOcpuHours = 3000
    settings.oci.allowanceMemoryHours = 18000
    expect(
      qualificationFailures(settings, 'cloudlab', now).some((value) => value.includes('744-hour')),
    ).toBe(false)
  })
  test('requires matching memory/compute tiers and current evidence', () => {
    const settings = fixture()
    settings.oci.allowanceMemoryHours = 18000
    settings.evidence.file = '/private/evidence'
    settings.evidence.sha256 = '0'.repeat(64)
    settings.evidence.reviewedAt = '2026-12-01T00:00:00Z'
    expect(qualificationFailures(settings, 'cloudlab', now)).toContain(
      'A1 allowance meters must use the same qualified entitlement tier.',
    )
    expect(qualificationFailures(settings, 'cloudlab', now)).toContain(
      'Evidence is future-dated or older than 30 days.',
    )
  })
  test('budgets the real full restore/replacement peak, not only current capacity', () => {
    expect(storageEnvelope(50, 50)).toEqual({
      allocatedGb: 100,
      restorePeakGb: 200,
      unallocatedGb: 100,
    })
    expect(() => storageEnvelope(50, 100)).toThrow('shared 200 GB')
    expect(() => storageEnvelope(49, 50)).toThrow('at least 50')
  })
  test('budgets a larger boot disk only with staged recovery', () => {
    expect(() => storageEnvelope(100, 50)).toThrow('shared 200 GB')
    expect(storageEnvelope(100, 50, 'staged')).toEqual({
      allocatedGb: 150,
      restorePeakGb: 200,
      unallocatedGb: 50,
    })
    expect(() => storageEnvelope(100, 51, 'staged')).toThrow('shared 200 GB')
  })
  test('prevents world-open administration, accidental paid activation and unknown config', () => {
    const settings = fixture()
    expect(() => settingsSchema.parse({ ...settings, unexpected: true })).toThrow()
    settings.oci.operatorCidrs = ['0.0.0.0/0']
    expect(() => settingsSchema.parse(settings)).toThrow()
    expect(() =>
      settingsSchema.shape.storage.parse({ ...enabledStorage(), purchaseApproved: false }),
    ).toThrow()
  })
  test('quota exceptions retain the full AD name and follow the tenancy deny', () => {
    const settings = fixture()
    settings.oci.workerOcpus = 4
    settings.oci.workerMemoryGb = 24
    const statements = quotaStatements(settings)
    expect(statements[1]).toContain("request.ad = 'EXMP:EU-FRANKFURT-1-AD-1'")
    expect(statements[0]).toContain('zero compute-core')
    expect(statements.filter((value) => value.includes('set compute-core'))).toHaveLength(2)
    expect(statements).toContain(
      "set compute-core quota standard-a1-core-regional-count to 4 in tenancy where request.region = 'eu-frankfurt-1'",
    )
    expect(statements).toContain(
      "set compute-memory quota standard-a1-memory-regional-count to 24 in tenancy where request.region = 'eu-frankfurt-1'",
    )
    expect(statements).toContain(
      "set block-storage quota volume-count to 2 in tenancy where request.ad = 'EXMP:EU-FRANKFURT-1-AD-1'",
    )
  })
  test('maintains an existing Box during a zero-node maintenance interval without permitting a new purchase', () => {
    const settings = fixture()
    const storage = enabledStorage()
    if (!storage.enabled) throw new Error('Expected enabled fixture.')
    settings.storage = { ...storage, stage: 'maintain' }
    settings.oci.workerCount = 0
    expect(
      qualificationFailures(settings, 'cloudlab', now).some((value) =>
        value.includes('Activate BX11'),
      ),
    ).toBe(false)
    const box = event(1, 'hcloud:index/storageBox:StorageBox', 'create', {
      storageBoxType: 'bx11',
      location: 'fsn1',
      deleteProtection: true,
    })
    expect(() => verifyPreview(`${box}\n${summary}`, settings)).toThrow('activation stage')
    const same = box.replace('"op":"create"', '"op":"same"')
    expect(verifyPreview(`${same}\n${summary}`, settings).events).toBe(2)
  })
  test('private path boundaries reject sibling-prefix and traversal escapes', () => {
    expect(isWithin('/repo/private/state', '/repo')).toBe(true)
    expect(isWithin('/repo-other/state', '/repo')).toBe(false)
    expect(isWithin('/repo/../private', '/repo')).toBe(false)
  })
})

describe('paid storage preflight', () => {
  test('compares exact gross decimals and requires zero setup fees', () => {
    const storage = enabledStorage()
    if (!storage.enabled) throw new Error('Expected enabled fixture.')
    const price = priceFixture()
    const [locationPrice] = price.prices
    if (!locationPrice) throw new Error('Expected a location price fixture.')
    expect(validateBoxPrice(price, storage)).toEqual({ type: 'bx11', monthlyGross: '3.8720' })
    locationPrice.price_monthly.gross = '3.8721'
    expect(() => validateBoxPrice(price, storage)).toThrow('exceeds')
    locationPrice.price_monthly.gross = '3.8720'
    locationPrice.setup_fee.gross = '0.0001'
    expect(() => validateBoxPrice(price, storage)).toThrow('exceeds')
  })
  test('unknown type, capacity and invalid IDs fail instead of silently coercing', () => {
    const storage = enabledStorage()
    if (!storage.enabled) throw new Error('Expected enabled fixture.')
    expect(() => validateBoxPrice({ ...priceFixture(), name: 'bx21' }, storage)).toThrow()
    expect(() => validateBoxPrice({ ...priceFixture(), size: 1000 }, storage)).toThrow()
    for (const value of ['12oops', '1e3', '', '0', '9007199254740992'])
      expect(() => numericBoxId(value)).toThrow()
    expect(numericBoxId('1333')).toBe(1333)
  })
})

describe('private preview validation', () => {
  test('requires one successful planning stream for the selected project and one stack', () => {
    const vcn = event(1, 'oci:Core/vcn:Vcn', 'same', {})
    const subnet = event(2, 'oci:Core/subnet:Subnet', 'same', {})
    const check = (...lines: string[]) => verifyPreview(lines.join('\n'), fixture())
    expect(check(subnet, vcn, summary).events).toBe(3)
    for (const lines of [
      [summary],
      [vcn, vcn, summary],
      [vcn, summary, summary.replace('99', '100')],
      [vcn, event(100, 'oci:Core/subnet:Subnet', 'create', {}), summary],
      [vcn.replace('cloudlab', 'cloudlab-guardrails'), summary],
      [vcn, subnet.replace('pulumi:dev', 'pulumi:other'), summary],
      [vcn.replace('"planning":true,', ''), summary],
      [vcn, '{"sequence":2,"errorEvent":{}}', summary],
      [vcn, '{"sequence":2,"diagnosticEvent":{"severity":"error"}}', summary],
      [vcn, '{"sequence":2,"resOpFailedEvent":{}}', summary],
      [vcn, summary.replace('false', 'true')],
      [event(1, 'oci:Identity/policy:Policy', 'create', {}), summary],
    ])
      expect(() => check(...lines)).toThrow()
  })
  test('rejects duplicate Basic clusters and missing storage retention', () => {
    const cluster = (id: number) =>
      event(id, 'oci:ContainerEngine/cluster:Cluster', 'same', {
        type: 'BASIC_CLUSTER',
        kubernetesVersion: 'v1.37.1',
      })
    expect(() => verifyPreview([cluster(1), cluster(2), summary].join('\n'), fixture())).toThrow(
      'allocation',
    )
    const volume = event(1, 'oci:Core/volume:Volume', 'same', {
      sizeInGbs: '50',
      vpusPerGb: '10',
      isAutoTuneEnabled: false,
    })
    expect(() =>
      verifyPreview(
        [volume.replace('"retainOnDelete":true', '"retainOnDelete":false'), summary].join('\n'),
        fixture(),
      ),
    ).toThrow('retainOnDelete')
  })
  test('never accepts a purchase while adopting an existing Box or an import while creating', () => {
    const settings = fixture()
    const storage = enabledStorage()
    if (!storage.enabled) throw new Error('Expected enabled fixture.')
    settings.storage = storage
    const box = (op: string) =>
      [
        event(1, 'hcloud:index/storageBox:StorageBox', op, {
          storageBoxType: 'bx11',
          location: 'fsn1',
          deleteProtection: true,
        }),
        summary,
      ].join('\n')
    expect(() => verifyPreview(box('import'), settings)).toThrow('adoption')
    settings.storage = { ...storage, mode: 'adopt', existingId: 123, purchaseApproved: false }
    expect(() => verifyPreview(box('create'), settings)).toThrow('create mode')
    expect(verifyPreview(box('import'), settings).events).toBe(2)
  })
  test('accepts native create events with null old state but rejects null new state', () => {
    const create = JSON.parse(
      event(1, 'oci:Core/volume:Volume', 'create', {
        sizeInGbs: '50',
        vpusPerGb: '0',
        isAutoTuneEnabled: false,
      }),
    )
    create.resourcePreEvent.metadata.old = null
    expect(verifyPreview(`${JSON.stringify(create)}\n${summary}`, fixture()).events).toBe(2)
    create.resourcePreEvent.metadata.new = null
    expect(() => verifyPreview(`${JSON.stringify(create)}\n${summary}`, fixture())).toThrow()
  })
  test('identity bootstrap excludes workload provisioning, console access and duplicate identities', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    })
    const user = {
      userName: 'cloudlab-operator',
      active: true,
      forceDelete: false,
      emails: {
        [runtime.specialSigKey]: runtime.specialSecretSig,
        ciphertext: 'TEST-ONLY-ENCRYPTED-CONTACT',
      },
      urnietfparamsscimschemasoracleidcsextensioncapabilitiesUser: {
        __defaults: [],
        canUseApiKeys: true,
        canUseConsole: false,
        canUseConsolePassword: false,
        canUseAuthTokens: false,
        canUseCustomerSecretKeys: false,
        canUseDbCredentials: false,
        canUseOauth2clientCredentials: false,
        canUseSmtpCredentials: false,
      },
    }
    const identityEvent = (
      sequence: number,
      type: string,
      op: string,
      inputs: Record<string, unknown>,
    ) => event(sequence, type, op, inputs, true, 'cloudlab-bootstrap')
    const userType = 'oci:Identity/domainsUser:DomainsUser'
    const group = identityEvent(2, 'oci:Identity/domainsGroup:DomainsGroup', 'create', {
      displayName: 'cloudlab-operators',
      idcsEndpoint: 'https://example.identity.oraclecloud.com',
      attributeSets: ['default', 'request'],
      attributes: 'members',
      forceDelete: false,
      members: [{ type: 'User', value: 'new-user' }],
    })
    const key = identityEvent(3, 'oci:Identity/domainsApiKey:DomainsApiKey', 'create', {
      key: publicKey.trim(),
    })
    const stream = (userInput: Record<string, unknown>, extra = '') =>
      [identityEvent(1, userType, 'create', userInput), group, key, extra, summary]
        .filter(Boolean)
        .join('\n')
    expect(verifyBootstrapPreview(stream(user), fixture(), publicKey).events).toBe(4)
    const selectionUpdate = JSON.parse(group)
    selectionUpdate.resourcePreEvent.metadata.op = 'update'
    selectionUpdate.resourcePreEvent.metadata.diffs = ['attributeSets', 'members']
    selectionUpdate.resourcePreEvent.metadata.old = {
      inputs: {
        ...selectionUpdate.resourcePreEvent.metadata.new.inputs,
        attributeSets: undefined,
        attributes: undefined,
      },
      protect: true,
      retainOnDelete: true,
    }
    const repairStream = () =>
      [
        identityEvent(1, userType, 'same', user),
        JSON.stringify(selectionUpdate),
        key,
        summary,
      ].join('\n')
    expect(verifyBootstrapPreview(repairStream(), fixture(), publicKey).events).toBe(4)
    selectionUpdate.resourcePreEvent.metadata.old.inputs.members = [
      { type: 'User', value: 'different-user' },
    ]
    expect(() => verifyBootstrapPreview(repairStream(), fixture(), publicKey)).toThrow()
    selectionUpdate.resourcePreEvent.metadata.old.inputs.members = [
      { type: 'User', value: 'new-user' },
    ]
    selectionUpdate.resourcePreEvent.metadata.diffs.push('displayName')
    expect(() => verifyBootstrapPreview(repairStream(), fixture(), publicKey)).toThrow()
    expect(() =>
      verifyBootstrapPreview(stream({ ...user, emails: undefined }), fixture(), publicKey),
    ).toThrow()
    expect(() =>
      verifyBootstrapPreview(
        stream({
          ...user,
          emails: [{ value: 'operator@example.test', primary: true, type: 'work' }],
        }),
        fixture(),
        publicKey,
      ),
    ).toThrow()
    expect(() => verifyBootstrapPreview(stream(user), fixture(), privateKey)).toThrow('public SPKI')
    expect(() => verifyBootstrapPreview(stream(user), fixture(), 'wrong-key')).toThrow()
    expect(() =>
      verifyBootstrapPreview(
        stream({
          ...user,
          urnietfparamsscimschemasoracleidcsextensioncapabilitiesUser: {
            ...user.urnietfparamsscimschemasoracleidcsextensioncapabilitiesUser,
            canUseConsole: true,
          },
        }),
        fixture(),
        publicKey,
      ),
    ).toThrow()
    expect(() =>
      verifyBootstrapPreview(
        stream(user, identityEvent(4, userType, 'create', user)),
        fixture(),
        publicKey,
      ),
    ).toThrow('exactly one')
    expect(() =>
      verifyBootstrapPreview(
        stream(user, identityEvent(4, 'oci:ContainerEngine/cluster:Cluster', 'create', {})),
        fixture(),
        publicKey,
      ),
    ).toThrow('three intended')
    expect(() =>
      verifyBootstrapPreview(
        stream(user).replace('"retainOnDelete":true', '"retainOnDelete":false'),
        fixture(),
        publicKey,
      ),
    ).toThrow('retained')
  })
  test('rejects unknown SKUs, replacements and incomplete previews', () => {
    const settings = fixture()
    expect(() =>
      verifyPreview(
        `${event(1, 'oci:Core/instance:Instance', 'create', {})}\n${summary}`,
        settings,
      ),
    ).toThrow('Unapproved')
    expect(() =>
      verifyPreview(`${event(1, 'oci:Core/volume:Volume', 'replace', {})}\n${summary}`, settings),
    ).toThrow('replacement')
    expect(() => verifyPreview(event(1, 'oci:Core/volume:Volume', 'create', {}), settings)).toThrow(
      'truncated',
    )
  })
  test('permits the retained 50 GB 0-VPU volume but rejects performance and capacity changes', () => {
    const inputs = { sizeInGbs: '50', vpusPerGb: '0', isAutoTuneEnabled: false }
    expect(
      verifyPreview(
        `${event(1, 'oci:Core/volume:Volume', 'create', inputs)}\n${summary}`,
        fixture(),
      ).events,
    ).toBe(2)
    expect(() =>
      verifyPreview(
        `${event(1, 'oci:Core/volume:Volume', 'update', { ...inputs, vpusPerGb: '20' })}\n${summary}`,
        fixture(),
      ),
    ).toThrow()
    expect(() =>
      verifyPreview(
        `${event(1, 'oci:Core/volume:Volume', 'update', { ...inputs, sizeInGbs: '100' })}\n${summary}`,
        fixture(),
      ),
    ).toThrow()
    const upgrade = (from: string, to: string) => {
      const value = JSON.parse(
        event(1, 'oci:Core/volume:Volume', 'update', { ...inputs, vpusPerGb: to }),
      )
      value.resourcePreEvent.metadata.old = {
        inputs: { ...inputs, vpusPerGb: from },
        protect: true,
        retainOnDelete: true,
      }
      return `${JSON.stringify(value)}\n${summary}`
    }
    expect(verifyPreview(upgrade('0', '10'), fixture()).events).toBe(2)
    expect(() => verifyPreview(upgrade('10', '20'), fixture())).toThrow()
    expect(() =>
      verifyPreview(
        `${event(1, 'oci:Core/volume:Volume', 'create', inputs, false)}\n${summary}`,
        fixture(),
      ),
    ).toThrow('protection')
  })
  test('never purchases storage together with OCI changes or doubles initial config allocation', () => {
    const settings = fixture()
    settings.storage = enabledStorage()
    const box = event(1, 'hcloud:index/storageBox:StorageBox', 'create', {
      storageBoxType: 'bx11',
      location: 'fsn1',
      deleteProtection: true,
    })
    const volume = event(2, 'oci:Core/volume:Volume', 'create', {
      sizeInGbs: '50',
      vpusPerGb: '0',
      isAutoTuneEnabled: false,
    })
    expect(() => verifyPreview([box, volume, summary].join('\n'), settings)).toThrow(
      'verify OCI viability',
    )
    expect(() =>
      verifyPreview(
        [volume, volume.replace('"sequence":2', '"sequence":3'), summary].join('\n'),
        fixture(),
      ),
    ).toThrow('allocation')
  })
})

test('checked-in example is strict JSON with no deployable authorization', () => {
  const parsed: unknown = JSON.parse(readFileSync(examplePath, 'utf8'))
  expect(settingsSchema.parse(parsed).authorization.ociProvisioning).toBe(false)
})
