import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'
import { assertKubeconfigBinding } from '../../infra/shared/kubernetes.js'
import { privateFile, verifyRuntime } from '../../infra/shared/runtime.js'
import { loadSettings } from '../../infra/shared/settings.js'

const root = resolve(__dirname, '../..')
const dir = resolve(homedir(), '.config/cloudlab')
const mode = process.argv[3] ?? '--prepare'
if (!['--prepare', '--activate'].includes(mode))
  throw new Error('Use gitops:prepare <private-settings> [--prepare|--activate].')
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
const configFile = privateFile(resolve(dir, 'Pulumi.cloudlab.dev.yaml'), root)
const env = { ...process.env, SUPPRESS_LABEL_WARNING: 'True' }
function command(binary: string, args: string[], input?: string) {
  const result = spawnSync(binary, args, {
    cwd: binary === 'pulumi' ? resolve(root, 'infra/cloudlab') : root,
    env,
    input,
    encoding: 'utf8',
    timeout: 90000,
  })
  if (result.error || result.status !== 0)
    throw new Error(`GitOps ${binary} command failed; private output suppressed.`)
  return result.stdout
}
function jsonCommand(binary: string, args: string[], input?: string): unknown {
  try {
    return JSON.parse(command(binary, args, input))
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error('GitOps response is invalid JSON; private output suppressed.')
    throw error
  }
}
const origin = command('git', ['remote', 'get-url', 'origin']).trim()
const ownerAndRepo = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
  origin,
)?.[1]
if (!ownerAndRepo) throw new Error('Use an HTTPS GitHub origin for the public GitOps repository.')
const metadata = z
  .object({ private: z.literal(false), full_name: z.literal(ownerAndRepo) })
  .parse(jsonCommand('gh', ['api', `repos/${ownerAndRepo}`]))
const repoURL = `https://github.com/${metadata.full_name}.git`
const config = z
  .record(z.string(), z.object({ secret: z.boolean().optional() }))
  .parse(jsonCommand('pulumi', ['config', '--json', '--stack', 'dev', '--config-file', configFile]))
function getSecret(key: string) {
  if (!config[key]?.secret) throw new Error('Prepared GitOps keys must remain encrypted.')
  return command('pulumi', [
    'config',
    'get',
    key,
    '--stack',
    'dev',
    '--config-file',
    configFile,
  ]).trim()
}
function setSecret(key: string, value: string) {
  command(
    'pulumi',
    [
      'config',
      'set',
      key,
      '--secret',
      '--stack',
      'dev',
      '--config-file',
      configFile,
      '--non-interactive',
    ],
    `${value}\n`,
  )
}
const temp = mkdtempSync(resolve(dir, 'gitops-keys-'))
let sealing: { 'tls.crt': string; 'tls.key': string }
let cleanupSafe = true
try {
  if (config['cloudlab:sealedSecretsKey']) {
    const value = getSecret('cloudlab:sealedSecretsKey')
    let parsed: unknown
    try {
      parsed = JSON.parse(value)
    } catch (error) {
      if (error instanceof SyntaxError)
        throw new Error('Stored sealing key is invalid; private output suppressed.')
      throw error
    }
    sealing = z.object({ 'tls.crt': z.string().min(1), 'tls.key': z.string().min(1) }).parse(parsed)
  } else {
    command('openssl', [
      'req',
      '-x509',
      '-days',
      '3650',
      '-nodes',
      '-newkey',
      'rsa:4096',
      '-sha256',
      '-keyout',
      resolve(temp, 'tls.key'),
      '-out',
      resolve(temp, 'tls.crt'),
      '-subj',
      '/CN=cloudlab-sealed-secrets',
    ])
    sealing = {
      'tls.crt': readFileSync(resolve(temp, 'tls.crt')).toString('base64'),
      'tls.key': readFileSync(resolve(temp, 'tls.key')).toString('base64'),
    }
    setSecret('cloudlab:sealedSecretsKey', JSON.stringify(sealing))
  }
} finally {
  if (
    dirname(temp) !== realpathSync(dir) ||
    realpathSync(temp) !== temp ||
    lstatSync(temp).isSymbolicLink()
  ) {
    cleanupSafe = false
    console.error('Refusing cleanup outside the specific owned temporary key directory.')
  } else {
    rmSync(temp, { recursive: true })
  }
}
if (!cleanupSafe) throw new Error('Temporary key cleanup was unsafe; GitOps activation is blocked.')
const fingerprint = createHash('sha256')
  .update(Buffer.from(sealing['tls.crt'], 'base64'))
  .digest('hex')
if (mode === '--activate') {
  const kubeconfig = privateFile(resolve(dir, 'kubeconfig'), root)
  const foundation = z
    .object({ clusterId: z.string() })
    .parse(
      JSON.parse(readFileSync(privateFile(resolve(dir, 'foundation-review.json'), root), 'utf8')),
    )
  assertKubeconfigBinding(
    jsonCommand('kubectl', ['--kubeconfig', kubeconfig, 'config', 'view', '-o', 'json']),
    foundation.clusterId,
    settings.oci.operatorProfile,
  )
  const review = z
    .object({
      reviewedAt: z.iso.datetime(),
      restoredPulumiSecretDecryptionVerified: z.literal(true),
      restoredConfigSecretsVerified: z.number().min(6),
    })
    .parse(
      JSON.parse(readFileSync(privateFile(resolve(dir, 'recovery-review.json'), root), 'utf8')),
    )
  if (Date.now() - Date.parse(review.reviewedAt) > 60 * 60_000) {
    throw new Error('Restore all encrypted GitOps keys before activation.')
  }
  const sealingSecret = {
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'kubernetes.io/tls',
    metadata: {
      name: 'sealed-secrets-key-cloudlab',
      namespace: 'kube-system',
      labels: { 'sealedsecrets.bitnami.com/sealed-secrets-key': 'active' },
    },
    data: sealing,
  }
  {
    const object = sealingSecret
    const current = command('kubectl', [
      '--kubeconfig',
      kubeconfig,
      'get',
      'secret',
      object.metadata.name,
      '-n',
      object.metadata.namespace,
      '--ignore-not-found',
      '-o',
      'json',
    ])
    if (current.trim()) {
      let parsed: unknown
      try {
        parsed = JSON.parse(current)
      } catch (error) {
        if (error instanceof SyntaxError)
          throw new Error('Existing GitOps identity response invalid; private output suppressed.')
        throw error
      }
      const existing = z.object({ data: z.record(z.string(), z.string()) }).parse(parsed)
      if (Object.entries(object.data).some(([key, value]) => existing.data[key] !== value)) {
        throw new Error('Do not overwrite a changed GitOps signing or repository identity.')
      }
    }
    command(
      'kubectl',
      [
        '--kubeconfig',
        kubeconfig,
        'apply',
        '--server-side',
        '--field-manager=cloudlab-bootstrap',
        '-f',
        '-',
      ],
      JSON.stringify(object),
    )
  }
}
writeFileSync(
  resolve(dir, 'gitops-key-review.json'),
  `${JSON.stringify(
    {
      reviewedAt: new Date().toISOString(),
      repository: metadata.full_name,
      repoURL,
      authentication: 'anonymous',
      encryptedSealingKey: true,
      sealingCertificateSha256: fingerprint,
      initializedOnMac: true,
      installedInCluster: mode === '--activate',
      cloudProvisioningCredentialsInCluster: false,
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
)
console.log(
  mode === '--activate'
    ? 'Public Git source verified and pre-backed-up sealing identity installed.'
    : 'Public Git source verified and the sealing key is encrypted locally.',
)
