import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as oci from '@pulumi/oci'
import * as pulumi from '@pulumi/pulumi'
import { z } from 'zod'
import { ociProviderArgs, privateFile, verifyPulumiCloudBackend } from '../shared/runtime.js'
import { loadSettings, ocid } from '../shared/settings.js'
import { createOperatorIdentity, validateOperatorPublicKey } from './resources.js'

const config = new pulumi.Config('cloudlab')
const repoRoot = resolve(__dirname, '../..')
const settings = loadSettings(privateFile(config.require('settingsFile'), repoRoot))
if (!settings.authorization.administrativeChanges || settings.oci.adminAuth !== 'SecurityToken') {
  throw new Error(
    'Identity bootstrap requires explicit authorization and temporary SecurityToken administration.',
  )
}
verifyPulumiCloudBackend(repoRoot)
const bootstrap = z
  .object({
    domainId: ocid('domain'),
    endpoint: z.url().refine((value) => {
      const url = new URL(value)
      return (
        url.protocol === 'https:' &&
        url.hostname.endsWith('.identity.oraclecloud.com') &&
        !url.username &&
        !url.password &&
        !url.port &&
        url.pathname === '/' &&
        !url.search &&
        !url.hash
      )
    }, 'Only an Oracle-owned HTTPS identity-domain endpoint is allowed.'),
    domainReviewFile: z.string(),
    domainReviewSha256: z.string().regex(/^[a-f0-9]{64}$/),
    publicKeyFile: z.string(),
    backupReviewFile: z.string(),
  })
  .strict()
  .parse(
    JSON.parse(
      readFileSync(privateFile(config.require('bootstrapSettingsFile'), repoRoot), 'utf8'),
    ),
  )
const domainFile = privateFile(bootstrap.domainReviewFile, repoRoot)
if (
  createHash('sha256').update(readFileSync(domainFile)).digest('hex') !==
  bootstrap.domainReviewSha256
) {
  throw new Error('Default identity-domain review changed.')
}
const domainReview = z
  .object({
    data: z.array(
      z.object({
        id: ocid('domain'),
        type: z.literal('DEFAULT'),
        url: z.url(),
        'lifecycle-state': z.literal('ACTIVE'),
      }),
    ),
  })
  .parse(JSON.parse(readFileSync(domainFile, 'utf8')))
if (
  domainReview.data.length !== 1 ||
  domainReview.data[0]?.id !== bootstrap.domainId ||
  domainReview.data[0]?.url !== bootstrap.endpoint
) {
  throw new Error('Bootstrap must use the single reviewed, existing Free/default domain.')
}
const backup = z
  .object({
    reviewedAt: z.iso.datetime(),
    encryptedFullStateBackup: z.literal(true),
    externalDeviceVerified: z.literal(true),
    restoredPulumiSecretDecryptionVerified: z.literal(true),
  })
  .parse(JSON.parse(readFileSync(privateFile(bootstrap.backupReviewFile, repoRoot), 'utf8')))
const age = Date.now() - Date.parse(backup.reviewedAt)
if (age < 0 || age > 86400000)
  throw new Error('A fresh encrypted external restore drill is required.')
const publicKey = validateOperatorPublicKey(
  readFileSync(privateFile(bootstrap.publicKeyFile, repoRoot), 'utf8'),
)
const provider = new oci.Provider(
  'cloudlab-bootstrap-admin',
  ociProviderArgs(settings, 'guardrails', repoRoot),
)
const endpoint = oci.identity
  .getDomainOutput({ domainId: bootstrap.domainId }, { provider })
  .apply((domain) => {
    if (
      domain.type !== 'DEFAULT' ||
      domain.state !== 'ACTIVE' ||
      domain.url !== bootstrap.endpoint
    ) {
      throw new Error(
        'Live identity-domain type/state/endpoint no longer matches the Free bootstrap.',
      )
    }
    return domain.url
  })
const operatorEmail = config.requireSecret('operatorEmail').apply((value) => z.email().parse(value))
const identity = createOperatorIdentity(endpoint, publicKey, provider, operatorEmail)
export const operatorUserOcid = identity.user.ocid
export const operatorGroupOcid = identity.group.ocid
export const operatorKeyFingerprint = identity.key.fingerprint
