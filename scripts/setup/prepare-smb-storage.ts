import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { privateFile, verifyRuntime } from '../../infra/shared/runtime.js'
import { loadSettings } from '../../infra/shared/settings.js'

const root = resolve(__dirname, '../..')
const dir = resolve(homedir(), '.config/cloudlab-example')
const settings = loadSettings(privateFile(process.argv[2] ?? '', root))
verifyRuntime(settings, 'cloudlab', root)
if (!settings.storage.enabled || settings.storage.stage !== 'maintain') {
  throw new Error('SMB preparation requires the existing maintained Box.')
}
function command(binary: string, args: string[], input?: string) {
  const result = spawnSync(binary, args, {
    cwd: binary === 'pulumi' ? resolve(root, 'infra/cloudlab') : root,
    input,
    encoding: 'utf8',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
  })
  if (result.error || result.status !== 0)
    throw new Error('SMB preparation failed; private output suppressed.')
  return result.stdout
}
const sealing = z
  .object({ 'tls.crt': z.string() })
  .parse(
    JSON.parse(
      command('pulumi', [
        'config',
        'get',
        'cloudlab:sealedSecretsKey',
        '--stack',
        'dev',
        '--config-file',
        privateFile(resolve(dir, 'Pulumi.cloudlab.dev.yaml'), root),
      ]),
    ),
  )
const certificate = Buffer.from(sealing['tls.crt'], 'base64').toString('utf8')
const certFile = resolve(dir, 'sealed-secrets-public.pem')
writeFileSync(certFile, certificate, { mode: 0o600 })
const fetched = command('kubeseal', [
  '--kubeconfig',
  privateFile(resolve(dir, 'kubeconfig'), root),
  '--controller-name',
  'sealed-secrets-controller',
  '--controller-namespace',
  'kube-system',
  '--fetch-cert',
])
if (
  createHash('sha256').update(fetched.trim()).digest('hex') !==
  createHash('sha256').update(certificate.trim()).digest('hex')
) {
  throw new Error('The running sealing controller does not use the Mac-custodied key.')
}
const state = z
  .object({
    deployment: z.object({
      resources: z.array(
        z.object({
          type: z.string(),
          outputs: z.record(z.string(), z.unknown()).optional(),
        }),
      ),
    }),
  })
  .parse(JSON.parse(command('pulumi', ['stack', 'export', '--stack', 'dev'])))
const values: Record<
  string,
  { source: string; volumeHandle: string; encryptedData: Record<string, string> }
> = {}
for (const role of ['writer', 'reader'] as const) {
  const resource = state.deployment.resources.find(
    (item) =>
      item.type === 'hcloud:index/storageBoxSubaccount:StorageBoxSubaccount' &&
      item.outputs?.description === `cloudlab-media-${role}`,
  )
  const account = z.object({ username: z.string(), server: z.string() }).parse(resource?.outputs)
  if (
    !/^u\d+-sub\d+$/.test(account.username) ||
    !/^[a-z0-9-]+\.your-storagebox\.de$/.test(account.server)
  ) {
    throw new Error('The actual Hetzner subaccount hostname/username is unqualified.')
  }
  const password = command('pulumi', [
    'stack',
    'output',
    `${role}Password`,
    '--stack',
    'dev',
    '--show-secrets',
  ]).trim()
  if (!password || password === '[secret]')
    throw new Error('Encrypted subaccount password is unavailable.')
  const secret = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Secret',
    type: 'Opaque',
    metadata: { name: `smb-${role}`, namespace: 'media' },
    data: {
      username: Buffer.from(account.username).toString('base64'),
      password: Buffer.from(password).toString('base64'),
    },
  })
  const sealed = z
    .object({ spec: z.object({ encryptedData: z.record(z.string(), z.string()) }) })
    .parse(JSON.parse(command('kubeseal', ['--cert', certFile, '--format', 'json'], secret)))
  values[role] = {
    source: `//${account.server}/${account.username}`,
    volumeHandle: `${account.server}#${role}#${account.username}`,
    encryptedData: sealed.spec.encryptedData,
  }
}
writeFileSync(resolve(dir, 'smb-storage-values.json'), `${JSON.stringify(values, null, 2)}\n`, {
  mode: 0o600,
})
console.log(
  'Dedicated subaccount UNC values and namespace-bound sealed credentials prepared outside Git; no mounts or transfers performed.',
)
