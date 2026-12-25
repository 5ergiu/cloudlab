import { runtime } from '@pulumi/pulumi'
import { z } from 'zod'
import { parsePreview } from '../shared/preview-events.js'
import { QualificationError } from '../shared/safety.js'
import type { Settings } from '../shared/settings.js'
import { validateOperatorPublicKey } from './resources.js'

const groupInputs = z.object({
  displayName: z.literal('cloudlab-operators'),
  forceDelete: z.literal(false),
  idcsEndpoint: z.string().min(1),
  members: z.array(z.object({ type: z.literal('User'), value: z.string().min(1) })).length(1),
})

export function verifyBootstrapPreview(jsonLines: string, settings: Settings, publicKey: string) {
  const expectedKey = validateOperatorPublicKey(publicKey).trim()
  const { events, steps } = parsePreview(jsonLines, 'cloudlab-bootstrap')
  const identityTypes = new Set([
    'oci:Identity/domainsUser:DomainsUser',
    'oci:Identity/domainsGroup:DomainsGroup',
    'oci:Identity/domainsApiKey:DomainsApiKey',
  ])
  const counts = new Map<string, number>()
  for (const metadata of steps) {
    const { type, op } = metadata
    let selectionRepair = false
    if (
      type === 'oci:Identity/domainsGroup:DomainsGroup' &&
      op === 'update' &&
      metadata.old &&
      metadata.new &&
      metadata.old.protect === true &&
      metadata.old.retainOnDelete === true &&
      metadata.diffs?.some((field) => ['attributeSets', 'attributes'].includes(field)) &&
      metadata.diffs.every((field) => ['attributeSets', 'attributes', 'members'].includes(field))
    ) {
      const before = groupInputs.safeParse(metadata.old.inputs)
      const after = groupInputs.safeParse(metadata.new.inputs)
      selectionRepair =
        before.success &&
        after.success &&
        JSON.stringify(before.data) === JSON.stringify(after.data) &&
        z
          .union([
            z.array(z.string()).length(0),
            z.tuple([z.literal('default'), z.literal('request')]),
          ])
          .optional()
          .safeParse(metadata.old.inputs.attributeSets).success &&
        metadata.old.inputs.attributes === undefined &&
        metadata.new.inputs.attributes === 'members' &&
        z
          .tuple([z.literal('default'), z.literal('request')])
          .safeParse(metadata.new.inputs.attributeSets).success
    }
    if (
      (!identityTypes.has(type) &&
        type !== 'pulumi:pulumi:Stack' &&
        type !== 'pulumi:providers:oci') ||
      (!['same', 'create', 'read'].includes(op) && !selectionRepair) ||
      !metadata.new
    ) {
      throw new QualificationError([
        'Bootstrap permits only the three intended identities and membership-preserving group read-selection repair.',
      ])
    }
    const input = metadata.new.inputs
    if (type === 'pulumi:providers:oci') {
      z.object({ region: z.literal(settings.oci.region), auth: z.literal('SecurityToken') }).parse(
        input,
      )
    }
    if (!identityTypes.has(type)) continue
    counts.set(type, (counts.get(type) ?? 0) + 1)
    if (metadata.new.protect !== true || metadata.new.retainOnDelete !== true) {
      throw new QualificationError(['Bootstrap identities must remain protected and retained.'])
    }
    if (type.endsWith(':DomainsUser')) {
      z.object({
        userName: z.literal('cloudlab-operator'),
        active: z.literal(true),
        forceDelete: z.literal(false),
        emails: z
          .object({
            [runtime.specialSigKey]: z.literal(runtime.specialSecretSig),
            ciphertext: z.string().min(1),
          })
          .strict(),
        password: z.undefined().optional(),
        roles: z.undefined().optional(),
        urnietfparamsscimschemasoracleidcsextensioncapabilitiesUser: z
          .object({
            __defaults: z.array(z.string()).optional(),
            canUseApiKeys: z.literal(true),
            canUseConsole: z.literal(false),
            canUseConsolePassword: z.literal(false),
            canUseAuthTokens: z.literal(false),
            canUseCustomerSecretKeys: z.literal(false),
            canUseDbCredentials: z.literal(false),
            canUseOauth2clientCredentials: z.literal(false),
            canUseSmtpCredentials: z.literal(false),
          })
          .strict(),
      }).parse(input)
    } else if (type.endsWith(':DomainsGroup')) {
      groupInputs
        .extend({
          attributeSets: z.tuple([z.literal('default'), z.literal('request')]),
          attributes: z.literal('members'),
        })
        .parse(input)
    } else {
      z.object({ key: z.literal(expectedKey) }).parse(input)
    }
  }
  if ([...identityTypes].some((type) => counts.get(type) !== 1)) {
    throw new QualificationError([
      'Bootstrap must declare exactly one user, group and public API key.',
    ])
  }
  return { events }
}
