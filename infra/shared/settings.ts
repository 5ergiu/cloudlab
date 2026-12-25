import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { worker } from '../contract.json'

export const ocid = (kind: string) =>
  z.string().regex(new RegExp(`^ocid1\\.${kind}\\.oc1\\.[a-z0-9.-]+$`))
export const decimal4 = z.string().regex(/^\d+\.\d{4}$/)

export function decimal4Units(value: string) {
  return BigInt(decimal4.parse(value).replace('.', ''))
}

const storage = z.discriminatedUnion('enabled', [
  z.object({ enabled: z.literal(false) }).strict(),
  z
    .object({
      enabled: z.literal(true),
      stage: z.enum(['activate', 'maintain']),
      mode: z.enum(['create', 'adopt']),
      existingId: z.number().int().positive().optional(),
      ownershipVerified: z.literal(true),
      purchaseApproved: z.boolean(),
      location: z.enum(['fsn1', 'hel1']),
      maxMonthlyGrossEur: decimal4,
      snapshots: z.union([z.literal(0), z.literal(3)]),
    })
    .strict()
    .superRefine((value, ctx) => {
      if ((value.mode === 'adopt') !== (value.existingId !== undefined)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Adoption requires an existing ID; creation must omit it.',
        })
      }
      if (value.mode === 'create' && !value.purchaseApproved) {
        ctx.addIssue({
          code: 'custom',
          message: 'A new paid BX11 needs separate purchase authorization.',
        })
      }
    }),
])

const deployment = z
  .object({
    domain: z.hostname(),
    tailnetDomain: z.hostname(),
    network: z
      .object({
        vcn: z.cidrv4(),
        publicSubnet: z.cidrv4(),
        workerSubnet: z.cidrv4(),
        podSubnet: z.cidrv4(),
      })
      .strict(),
    proxyCidrs: z.tuple([z.cidrv4(), z.cidrv4()]),
    backupVolume: z
      .object({ mount: z.string().startsWith('/Volumes/'), uuid: z.uuid() })
      .strict()
      .optional(),
  })
  .strict()

export const settingsSchema = z
  .object({
    schemaVersion: z.literal(1),
    deployment: deployment.optional(),
    evidence: z
      .object({
        reviewedAt: z.iso.datetime().nullable(),
        file: z.string().min(1).nullable(),
        sha256: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
        paygAllowanceConfirmed: z.boolean(),
        balancedBootConfirmedFree: z.boolean(),
        ociCostEstimateVerified: z.boolean(),
        sharedAllowancesAudited: z.boolean(),
        // Legacy settings may still include this flag. Traffic needs no price review.
        networkPricingConfirmed: z.boolean().optional(),
        independentRecoveryVerified: z.boolean(),
        operatorIdentityVerified: z.boolean(),
        effectiveQuotasVerified: z.boolean(),
        workerViable: z.boolean(),
        platformVerified: z.boolean(),
      })
      .strict(),
    authorization: z
      .object({
        administrativeChanges: z.boolean(),
        ociProvisioning: z.boolean(),
      })
      .strict(),
    ociCost: z
      .object({
        maxMonthlyGrossEur: decimal4,
        estimatedMonthlyGrossEur: decimal4.nullable(),
      })
      .strict(),
    oci: z
      .object({
        tenancyOcid: ocid('tenancy'),
        operatorGroupOcid: ocid('group'),
        adminProfile: z.string().regex(/^[A-Za-z0-9_-]+$/),
        operatorProfile: z.string().regex(/^[A-Za-z0-9_-]+$/),
        adminAuth: z.enum(['SecurityToken', 'ApiKey']),
        operatorAuth: z.enum(['SecurityToken', 'ApiKey']),
        region: z.literal('eu-frankfurt-1'),
        availabilityDomain: z.string().regex(/^[A-Za-z0-9]{4}:EU-FRANKFURT-1-AD-[123]$/),
        allowanceOcpuHours: z.union([z.literal(1500), z.literal(3000)]),
        allowanceMemoryHours: z.union([z.literal(9000), z.literal(18000)]),
        workerOcpus: z.union([z.literal(worker.smallOcpus), z.literal(worker.maxOcpus)]),
        workerMemoryGb: z.union([
          z.literal(worker.smallOcpus * worker.memoryPerOcpuGb),
          z.literal(worker.maxOcpus * worker.memoryPerOcpuGb),
        ]),
        workerCount: z.union([z.literal(0), z.literal(1)]),
        workerBootGb: z
          .union([z.literal(worker.defaultBootGb), z.literal(worker.largeBootGb)])
          .optional(),
        operatorCidrs: z
          .array(
            z.string().refine((value) => {
              const [address, prefix] = value.split('/')
              return prefix === '32' && z.ipv4().safeParse(address).success
            }, 'Use explicit IPv4 /32 administration addresses.'),
          )
          .min(1)
          .max(5),
        alertRecipient: z.email(),
        guardrailsStack: z.string().regex(/^[A-Za-z0-9_-]+\/cloudlab-guardrails\/[A-Za-z0-9_-]+$/),
      })
      .strict(),
    storage,
    dns: z.discriminatedUnion('enabled', [
      z.object({ enabled: z.literal(false) }).strict(),
      z
        .object({
          enabled: z.literal(true),
          zoneId: z.string().regex(/^[a-f0-9]{32}$/),
          zoneOwnershipVerified: z.literal(true),
          nlbIpv4: z.ipv4(),
          hostnames: z
            .array(z.enum(['plex']))
            .min(1)
            .default(['plex']),
        })
        .strict(),
    ]),
  })
  .strict()

export type Settings = z.infer<typeof settingsSchema>
export const deploymentDomain = (settings: Settings) =>
  settings.deployment?.domain ?? 'cloudlab.example.invalid'
export const deploymentLabelPrefix = (settings: Settings) =>
  settings.deployment ? `cloudlab.${settings.deployment.domain}` : deploymentDomain(settings)
export type EnabledStorage = Extract<Settings['storage'], { enabled: true }>

export function loadSettings(path: string): Settings {
  const source = readFileSync(path, 'utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(source)
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('Settings contain invalid JSON.')
    throw error
  }
  return settingsSchema.parse(parsed)
}
