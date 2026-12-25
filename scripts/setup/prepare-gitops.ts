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
const dir = resolve(homedir(), '.config/cloudlab-example')
const mode = process.argv[3] ?? '--prepare'
if (!['--prepare', '--activate'].includes(mode))
  throw new Error('Use gitops:prepare <private-settings> [--prepare|--activate].')
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
const configFile = privateFile(resolve(dir, 'Pulumi.cloudlab.dev.yaml'), root)
const repo = 'REPLACE_OWNER/cloudlab'
const repoURL = `ssh://git@github.com/${repo}.git`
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
const metadata = z
  .object({ private: z.literal(true), full_name: z.literal(repo) })
  .parse(jsonCommand('gh', ['api', `repos/${repo}`]))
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
let sshPrivate: string
let publicKey: string
let sealing: { 'tls.crt': string; 'tls.key': string }
let cleanupSafe = true
try {
  const sshFile = resolve(temp, 'id_ed25519')
  if (config['cloudlab:gitopsSshPrivateKey']) {
    sshPrivate = getSecret('cloudlab:gitopsSshPrivateKey')
    writeFileSync(sshFile, `${sshPrivate}\n`, { mode: 0o600 })
    publicKey = command('ssh-keygen', ['-y', '-f', sshFile]).trim()
  } else {
    command('ssh-keygen', [
      '-q',
      '-t',
      'ed25519',
      '-f',
      sshFile,
      '-N',
      '',
      '-C',
      'cloudlab-argocd-readonly',
    ])
    sshPrivate = readFileSync(sshFile, 'utf8').trim()
    publicKey = readFileSync(`${sshFile}.pub`, 'utf8').trim()
    setSecret('cloudlab:gitopsSshPrivateKey', sshPrivate)
  }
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
const keys = z
  .array(z.object({ id: z.number(), title: z.string(), key: z.string(), read_only: z.boolean() }))
  .parse(jsonCommand('gh', ['api', `repos/${repo}/keys`]))
const existing = keys.find((key) => key.title === 'cloudlab-argocd-readonly')
let keyId: number
if (existing) {
  if (
    !existing.read_only ||
    existing.key.split(' ').slice(0, 2).join(' ') !== publicKey.split(' ').slice(0, 2).join(' ')
  ) {
    throw new Error('Do not replace or broaden an existing GitOps deployment key.')
  }
  keyId = existing.id
} else {
  const created = z
    .object({ id: z.number(), read_only: z.literal(true) })
    .parse(
      jsonCommand(
        'gh',
        ['api', `repos/${repo}/keys`, '--method', 'POST', '--input', '-'],
        JSON.stringify({ title: 'cloudlab-argocd-readonly', key: publicKey, read_only: true }),
      ),
    )
  keyId = created.id
}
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
  const repositorySecret = {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: 'cloudlab-git',
      namespace: 'argocd',
      labels: { 'argocd.argoproj.io/secret-type': 'repository' },
    },
    stringData: { type: 'git', url: repoURL, sshPrivateKey: `${sshPrivate}\n` },
  }
  for (const object of [sealingSecret, repositorySecret]) {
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
      const expected =
        'data' in object
          ? object.data
          : Object.fromEntries(
              Object.entries(object.stringData).map(([key, value]) => [
                key,
                Buffer.from(value).toString('base64'),
              ]),
            )
      if (Object.entries(expected).some(([key, value]) => existing.data[key] !== value)) {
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
      readOnlyDeployKeyId: keyId,
      readOnlyDeployKey: true,
      encryptedPrivateKeys: true,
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
    ? 'Read-only Git access and pre-backed-up sealing identity installed; root Application still separate.'
    : 'Mac-owned Git/sealing keys encrypted; dedicated read-only GitHub deployment key prepared. No cluster keys installed.',
)
