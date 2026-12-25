import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { argoVersion } from '../../infra/shared/argo.js'
import { assertKubeconfigBinding } from '../../infra/shared/kubernetes.js'
import { privateFile, verifyRuntime } from '../../infra/shared/runtime.js'
import { loadSettings } from '../../infra/shared/settings.js'

const root = resolve(__dirname, '../..')
const dir = resolve(homedir(), '.config/cloudlab-example')
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
const foundation = z
  .object({ clusterId: z.string() })
  .parse(
    JSON.parse(readFileSync(privateFile(resolve(dir, 'foundation-review.json'), root), 'utf8')),
  )
const kubeconfig = privateFile(resolve(dir, 'kubeconfig'), root)
function privateCommand(command: string, args: string[], input?: string) {
  const result = spawnSync(command, args, {
    cwd: resolve(root, 'infra/cloudlab'),
    input,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, SUPPRESS_LABEL_WARNING: 'True' },
  })
  if (result.error || result.status !== 0) {
    throw new Error('Argo identity backup command failed; credential output suppressed.')
  }
  return result.stdout
}
function privateJson(command: string, args: string[]): unknown {
  try {
    return JSON.parse(privateCommand(command, args))
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new Error('Argo identity response is invalid JSON; credential output suppressed.')
    throw error
  }
}
assertKubeconfigBinding(
  privateJson('kubectl', ['--kubeconfig', kubeconfig, 'config', 'view', '-o', 'json']),
  foundation.clusterId,
  settings.oci.operatorProfile,
)
const secret = z
  .object({ data: z.record(z.string(), z.string()) })
  .parse(
    privateJson('kubectl', [
      '--kubeconfig',
      kubeconfig,
      '-n',
      'argocd',
      'get',
      'secret',
      'argocd-secret',
      '-o',
      'json',
    ]),
  )
for (const key of [
  'admin.password',
  'admin.passwordMtime',
  'server.secretkey',
  'tls.crt',
  'tls.key',
]) {
  if (!secret.data[key]) throw new Error('Argo server identity is not fully initialized.')
}
const value = JSON.stringify(
  Object.fromEntries(Object.entries(secret.data).sort(([a], [b]) => a.localeCompare(b))),
)
const encodedCertificate = secret.data['tls.crt']
if (!encodedCertificate) throw new Error('Argo TLS identity is missing.')
if (Buffer.byteLength(value) > 64 * 1024)
  throw new Error('Argo identity exceeds its bounded backup size.')
const configFile = privateFile(resolve(dir, 'Pulumi.cloudlab.dev.yaml'), root)
const config = z
  .record(z.string(), z.object({ secret: z.boolean().optional() }))
  .parse(privateJson('pulumi', ['config', '--json', '--stack', 'dev', '--config-file', configFile]))
const key = 'cloudlab:argocdServerSecret'
if (config[key]) {
  if (!config[key].secret) throw new Error('Argo identity backup must be an encrypted secret.')
  const previous = privateCommand('pulumi', [
    'config',
    'get',
    key,
    '--stack',
    'dev',
    '--config-file',
    configFile,
  ]).trim()
  if (previous !== value) {
    throw new Error('Argo identity changed; review rotation before replacing its encrypted backup.')
  }
} else {
  privateCommand(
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
const receipt = {
  reviewedAt: new Date().toISOString(),
  clusterId: foundation.clusterId,
  argoVersion,
  serverIdentityEncrypted: true,
  liveCredentialRotationPerformed: false,
  tlsCertificateSha256: createHash('sha256')
    .update(Buffer.from(encodedCertificate, 'base64'))
    .digest('hex'),
}
writeFileSync(
  resolve(dir, 'argocd-identity-review.json'),
  `${JSON.stringify(receipt, null, 2)}\n`,
  { mode: 0o600 },
)
console.log(
  'Argo signing key, TLS identity and admin hash saved encrypted outside Git; no live credentials changed.',
)
