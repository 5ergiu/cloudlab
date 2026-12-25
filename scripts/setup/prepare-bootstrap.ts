import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { ensureOciApiKeyLabel } from '../../infra/shared/oci-signing-key.js'
import {
  isWithin,
  privateFile,
  readOciProfiles,
  verifyPulumiCloudBackend,
} from '../../infra/shared/runtime.js'
import { loadSettings, ocid } from '../../infra/shared/settings.js'

const repoRoot = resolve(__dirname, '../..')
const settingsFile = privateFile(process.argv[2] ?? '', repoRoot)
const settings = loadSettings(settingsFile)
if (!settings.authorization.administrativeChanges || settings.oci.adminAuth !== 'SecurityToken') {
  throw new Error(
    'Authorize administrative bootstrap and use a temporary SecurityToken admin session.',
  )
}
verifyPulumiCloudBackend(repoRoot)
const privateDir = resolve(homedir(), '.config/cloudlab-example')
function privateDirectory(path: string) {
  const stat = statSync(path)
  if (
    lstatSync(path).isSymbolicLink() ||
    !stat.isDirectory() ||
    (stat.mode & 0o077) !== 0 ||
    isWithin(realpathSync(path), realpathSync(repoRoot))
  ) {
    throw new Error('Bootstrap directories must be private, outside Git, and not symlinks.')
  }
}
function writePrivate(path: string, content: string) {
  if (existsSync(path)) {
    privateFile(path, repoRoot)
    if (lstatSync(path).isSymbolicLink())
      throw new Error('Refusing to overwrite a private-file symlink.')
  }
  writeFileSync(path, content, { mode: 0o600 })
}
privateDirectory(privateDir)
const keyDir = resolve(privateDir, 'oci')
mkdirSync(keyDir, { recursive: true, mode: 0o700 })
privateDirectory(keyDir)
const privateKeyFile = resolve(keyDir, 'operator.pem')
const publicKeyFile = resolve(keyDir, 'operator-public.pem')
if (!existsSync(privateKeyFile)) {
  if (existsSync(publicKeyFile))
    throw new Error('Restore the existing private key; do not rotate it silently.')
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(privateKeyFile, keys.privateKey, { mode: 0o600, flag: 'wx' })
}
ensureOciApiKeyLabel(privateKeyFile, repoRoot)
const publicKey = createPublicKey(readFileSync(privateFile(privateKeyFile, repoRoot)))
const pem = publicKey.export({ type: 'spki', format: 'pem' })
if (existsSync(publicKeyFile) && readFileSync(publicKeyFile, 'utf8') !== pem) {
  throw new Error('Existing public/private signing keys disagree.')
}
if (!existsSync(publicKeyFile)) writeFileSync(publicKeyFile, pem, { mode: 0o600, flag: 'wx' })
privateFile(publicKeyFile, repoRoot)
const fingerprint = createHash('md5')
  .update(publicKey.export({ type: 'spki', format: 'der' }))
  .digest('hex')
  .match(/.{2}/g)
  ?.join(':')
if (!fingerprint) throw new Error('Signing-key fingerprint could not be derived.')
const keyMetadataFile = resolve(keyDir, 'operator-key-metadata.json')
const existingKeyMetadata = existsSync(keyMetadataFile)
  ? z
      .object({
        privateKeyFile: z.string(),
        publicKeyFile: z.string(),
        fingerprint: z.literal(fingerprint),
        userOcid: ocid('user').optional(),
        groupOcid: ocid('group').optional(),
        tenancyOcid: z.literal(settings.oci.tenancyOcid).optional(),
        region: z.literal(settings.oci.region).optional(),
        profile: z.literal(settings.oci.operatorProfile).optional(),
      })
      .strict()
      .parse(JSON.parse(readFileSync(privateFile(keyMetadataFile, repoRoot), 'utf8')))
  : {}
writePrivate(
  keyMetadataFile,
  `${JSON.stringify(
    {
      ...existingKeyMetadata,
      privateKeyFile,
      publicKeyFile,
      fingerprint,
    },
    null,
    2,
  )}\n`,
)

const discovery = readOciProfiles(
  privateFile(resolve(homedir(), '.oci/cloudlab-discovery-config'), repoRoot),
).get('CLOUDLAB_DISCOVERY')
if (
  !discovery ||
  discovery.get('tenancy') !== settings.oci.tenancyOcid ||
  !discovery.get('key_file') ||
  !discovery.get('security_token_file')
) {
  throw new Error('The explicit discovery session does not match the approved tenancy.')
}
const standardConfig = resolve(homedir(), '.oci/config')
const existing = existsSync(standardConfig)
  ? readFileSync(privateFile(standardConfig, repoRoot), 'utf8')
  : ''
const existingAdmin = existsSync(standardConfig)
  ? readOciProfiles(standardConfig).get(settings.oci.adminProfile)
  : undefined
if (existingAdmin) {
  for (const field of ['tenancy', 'key_file', 'security_token_file']) {
    if (existingAdmin.get(field) !== discovery.get(field)) {
      throw new Error(
        'An existing admin profile differs; review it rather than overwriting credentials.',
      )
    }
  }
} else {
  const fields = [...discovery].map(([key, value]) => `${key}=${value}`).join('\n')
  writePrivate(
    standardConfig,
    `${existing.trimEnd()}\n\n[${settings.oci.adminProfile}]\n${fields}\nregion=${settings.oci.region}\n`,
  )
}
const domainsFile = process.argv[3]
if (!domainsFile) throw new Error('Supply the private reviewed identity-domain inventory file.')
const reviewedDomainFile = privateFile(domainsFile, repoRoot)
const domains = JSON.parse(readFileSync(reviewedDomainFile, 'utf8')).data
if (
  !Array.isArray(domains) ||
  domains.length !== 1 ||
  domains[0].type !== 'DEFAULT' ||
  domains[0]['lifecycle-state'] !== 'ACTIVE'
) {
  throw new Error('Bootstrap requires the single existing Free/default identity domain.')
}
const bootstrapFile = resolve(privateDir, 'bootstrap-settings.json')
writePrivate(
  bootstrapFile,
  `${JSON.stringify(
    {
      domainId: domains[0].id,
      endpoint: domains[0].url,
      domainReviewFile: reviewedDomainFile,
      domainReviewSha256: createHash('sha256')
        .update(readFileSync(reviewedDomainFile))
        .digest('hex'),
      publicKeyFile,
      backupReviewFile: resolve(privateDir, 'recovery-review.json'),
    },
    null,
    2,
  )}\n`,
)
const projectDir = resolve(privateDir, 'bootstrap-project')
mkdirSync(projectDir, { recursive: true, mode: 0o700 })
privateDirectory(projectDir)
writePrivate(resolve(projectDir, 'Pulumi.yaml'), 'name: cloudlab-bootstrap\nruntime: nodejs\n')
function pulumi(args: string[]) {
  const result = spawnSync('pulumi', args, { cwd: projectDir, encoding: 'utf8', timeout: 30000 })
  if (result.error || result.status !== 0)
    throw new Error(`Local Pulumi ${args[0]} failed; private output suppressed.`)
  return result.stdout
}
const stacks = JSON.parse(pulumi(['stack', 'ls', '--json', '--non-interactive']))
if (!Array.isArray(stacks)) throw new Error('Unexpected local stack inventory.')
if (!stacks.some((stack) => /(^|\/)dev$/.test(stack.name))) {
  pulumi([
    'stack',
    'init',
    'dev',
    '--no-select',
    '--secrets-provider',
    'passphrase',
    '--yes',
    '--non-interactive',
  ])
}
const configFile = resolve(privateDir, 'Pulumi.bootstrap.dev.yaml')
if (existsSync(configFile)) {
  privateFile(configFile, repoRoot)
  if (lstatSync(configFile).isSymbolicLink())
    throw new Error('Bootstrap config must not be a symlink.')
}
for (const [key, value] of [
  ['settingsFile', settingsFile],
  ['bootstrapSettingsFile', bootstrapFile],
]) {
  if (!key || !value) throw new Error('Bootstrap configuration path is absent.')
  pulumi([
    'config',
    'set',
    `cloudlab:${key}`,
    value,
    '--plaintext',
    '--config-file',
    configFile,
    '--stack',
    'dev',
    '--non-interactive',
  ])
}
chmodSync(configFile, 0o600)
console.log(
  JSON.stringify({
    temporaryAdminProfilePrepared: true,
    operatorSigningKeyPrepared: true,
    bootstrapStackPrepared: true,
    identitiesCreatedByThisCommand: false,
    externalBackupAndRestoreRequiredBeforePreview: true,
  }),
)
