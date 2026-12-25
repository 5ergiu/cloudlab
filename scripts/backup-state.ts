import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, resolve } from 'node:path'
import { verifyRestoredCloudlabSecrets } from '../infra/shared/recovery.js'
import { isWithin } from '../infra/shared/runtime.js'
import { loadSettings } from '../infra/shared/settings.js'

const repoRoot = realpathSync(resolve(__dirname, '..'))
const privateDir = resolve(homedir(), '.config/cloudlab')
const repository = process.argv[2]
const [organization, , stack] = loadSettings(
  resolve(privateDir, 'settings.json'),
).oci.guardrailsStack.split('/')
const backend = process.env.PULUMI_BACKEND_URL
const passwordFile = process.env.PULUMI_CONFIG_PASSPHRASE_FILE
if (
  !repository ||
  !isAbsolute(repository) ||
  (backend && backend !== 'https://api.pulumi.com') ||
  !passwordFile
) {
  throw new Error(
    'Provide an absolute external backup repository, Pulumi Cloud login and passphrase file.',
  )
}
for (const path of [privateDir, passwordFile]) {
  if (isWithin(realpathSync(path), repoRoot) || (statSync(path).mode & 0o077) !== 0) {
    throw new Error('Configuration and passphrase must be private and outside Git.')
  }
}
const parent = realpathSync(dirname(repository))
if (
  isWithin(parent, repoRoot) ||
  isWithin(parent, privateDir) ||
  statSync(parent).dev === statSync(privateDir).dev
) {
  throw new Error(
    'Backups require a separate local filesystem outside Git and the source directories.',
  )
}
if (process.platform !== 'darwin') {
  throw new Error('This initial physical-device recovery qualification is macOS-only.')
}
const disk = spawnSync('diskutil', ['info', '-plist', parent])
const converted = spawnSync('plutil', ['-convert', 'json', '-o', '-', '-'], {
  input: disk.stdout,
  encoding: 'utf8',
})
if (disk.status !== 0 || converted.status !== 0)
  throw new Error('External-device inspection failed.')
const diskInfo = JSON.parse(converted.stdout)
if (
  diskInfo.Internal !== false ||
  diskInfo.FilesystemType !== 'apfs' ||
  diskInfo.Writable !== true
) {
  throw new Error('The initial backup requires a writable external APFS volume, not SMB.')
}
const space = statfsSync(parent)
if (space.bavail * space.bsize < 1024 ** 3) throw new Error('External backup space is below 1 GiB.')

function manifest(directory: string, result = new Map<string, string>()) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name)
    if (entry.isSymbolicLink()) throw new Error('Recovery sources must not contain symlinks.')
    if (entry.isDirectory()) manifest(path, result)
    else if (entry.isFile())
      result.set(path, createHash('sha256').update(readFileSync(path)).digest('hex'))
  }
  return result
}
const exportDir = mkdtempSync(resolve(privateDir, 'pulumi-cloud-export-'))
const cloudStackExports = [
  ['infra/bootstrap', `${organization}/cloudlab-bootstrap/${stack}`, 'cloudlab-bootstrap-dev.json'],
  [
    'infra/guardrails',
    `${organization}/cloudlab-guardrails/${stack}`,
    'cloudlab-guardrails-dev.json',
  ],
  ['infra/cloudlab', `${organization}/cloudlab/${stack}`, 'cloudlab-dev.json'],
] as const
for (const [project, stack, filename] of cloudStackExports) {
  const result = spawnSync(
    'pulumi',
    ['stack', 'export', '--stack', stack, '--file', resolve(exportDir, filename)],
    { cwd: resolve(repoRoot, project), env: process.env, encoding: 'utf8', timeout: 120000 },
  )
  if (result.error || result.status !== 0) {
    throw new Error(`Pulumi Cloud export failed for ${stack}.`)
  }
}
const files = manifest(privateDir)
if ([...files.keys()].reduce((total, path) => total + statSync(path).size, 0) > 50 * 1024 ** 2) {
  throw new Error('Initial state/config recovery payload exceeds its 50 MiB bound.')
}
const env = { ...process.env, RESTIC_REPOSITORY: repository, RESTIC_PASSWORD_FILE: passwordFile }
function restic(args: string[]) {
  const result = spawnSync('restic', args, { env, encoding: 'utf8', timeout: 120000 })
  if (result.error || result.status !== 0) {
    throw new Error(`Restic ${args[0]} failed; output suppressed to protect private metadata.`)
  }
  return result.stdout
}
try {
  const stat = lstatSync(repository)
  if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0) {
    throw new Error('Existing backup repository must be a protected regular directory.')
  }
  if (readdirSync(repository).length === 0) restic(['init'])
  else restic(['cat', 'config'])
} catch (error) {
  if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  mkdirSync(repository, { mode: 0o700 })
  restic(['init'])
}
const backupOutput = restic(['backup', privateDir, '--tag', 'cloudlab-state', '--json'])
const summary = backupOutput
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
  .find((item) => item.message_type === 'summary')
if (!summary || !/^[a-f0-9]{64}$/.test(summary.snapshot_id)) {
  throw new Error('Restic did not produce a verifiable snapshot identifier.')
}
restic(['check', '--read-data'])
const restoreDir = mkdtempSync(resolve(privateDir, 'restore-check-'))
try {
  restic(['restore', summary.snapshot_id, '--target', restoreDir, '--verify'])
  for (const [source, expected] of files) {
    const restored = resolve(restoreDir, source.slice(1))
    if (createHash('sha256').update(readFileSync(restored)).digest('hex') !== expected) {
      throw new Error('Restored state/configuration differs from the source snapshot.')
    }
  }
  const restoredPrivate = resolve(restoreDir, privateDir.slice(1))
  const restoredEnv = {
    ...process.env,
    PULUMI_CONFIG_PASSPHRASE_FILE: resolve(restoredPrivate, 'pulumi-passphrase'),
  }
  function pulumiJson(args: string[], selectedEnv: NodeJS.ProcessEnv) {
    const result = spawnSync(
      'pulumi',
      [...args, '--stack', `${organization}/cloudlab/${stack}`, '--non-interactive'],
      {
        cwd: resolve(repoRoot, 'infra/cloudlab'),
        env: selectedEnv,
        encoding: 'utf8',
        timeout: 30000,
      },
    )
    if (result.error || result.status !== 0) {
      throw new Error('Pulumi Cloud secret verification failed; plaintext output suppressed.')
    }
    try {
      return JSON.parse(result.stdout)
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(
          'Pulumi Cloud secret response is invalid JSON; plaintext output suppressed.',
        )
      }
      throw error
    }
  }
  const secrets = verifyRestoredCloudlabSecrets(
    pulumiJson(
      [
        'config',
        '--json',
        '--show-secrets',
        '--config-file',
        resolve(privateDir, 'Pulumi.cloudlab.dev.yaml'),
      ],
      process.env,
    ),
    pulumiJson(
      [
        'config',
        '--json',
        '--show-secrets',
        '--config-file',
        resolve(restoredPrivate, 'Pulumi.cloudlab.dev.yaml'),
      ],
      restoredEnv,
    ),
    pulumiJson(['stack', 'output', '--json', '--show-secrets'], process.env),
    pulumiJson(['stack', 'output', '--json', '--show-secrets'], restoredEnv),
  )
  const review = {
    reviewedAt: new Date().toISOString(),
    repository,
    snapshotId: summary.snapshot_id,
    externalDeviceVerified: true,
    encryptedFullStateBackup: true,
    restoredFilesVerified: files.size,
    pulumiCloudStateHosted: true,
    restoredPulumiSecretDecryptionVerified: true,
    restoredConfigSecretsVerified: secrets.configSecretsVerified,
    restoredStorageCredentialsVerified: secrets.storageCredentialsVerified,
    pulumiCloudStackExportsVerified: cloudStackExports.length,
    recoveryKeyHeldIndependently: false,
    independentRecoveryVerified: false,
  }
  writeFileSync(
    resolve(privateDir, 'recovery-review.json'),
    `${JSON.stringify(review, null, 2)}\n`,
    {
      mode: 0o600,
    },
  )
  console.log(
    JSON.stringify({
      encryptedExternalBackupCreated: true,
      restoredFilesVerified: files.size,
      pulumiCloudStateHosted: true,
      restoredSecretDecryptionVerified: true,
      restoredStorageCredentialsVerified: secrets.storageCredentialsVerified,
      pulumiCloudStackExportsVerified: cloudStackExports.length,
      recoveryKeyHeldIndependently: false,
    }),
  )
} finally {
  if (!isWithin(realpathSync(restoreDir), realpathSync(privateDir))) {
    console.error('Refusing cleanup outside the resolved restore-test directory.')
    process.exitCode = 1
  } else {
    rmSync(restoreDir, { recursive: true })
    rmSync(exportDir, { recursive: true })
  }
}
