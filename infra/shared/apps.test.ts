import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const root = resolve(__dirname, '../..')

function render(overrides: Record<string, unknown>) {
  const args = ['template', 'cloudlab-apps', 'kubernetes/apps', '--set', 'enabled=true']
  for (const [key, value] of Object.entries(overrides)) {
    args.push('--set', `${key}=${String(value)}`)
  }
  return spawnSync('helm', args, { cwd: root, encoding: 'utf8', timeout: 30000 })
}

test('Root GitOps renders an Argo Application with the apps source and destination', () => {
  const result = spawnSync(
    'helm',
    [
      'template',
      'cloudlab-root',
      'kubernetes/gitops',
      '--set',
      'apps.enabled=true,apps.values.enabled=true,apps.values.bitwarden.enabled=true,apps.values.bitwarden.smtpEgress=true,apps.values.bitwarden.image=stale,repoURL=https://example.com/cloudlab',
    ],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  )
  expect(result.status).toBe(0)
  const objects = Bun.YAML.parse(result.stdout) as ({
    kind: string
    metadata: { name: string }
    spec: unknown
  } | null)[]
  const app = objects.find(
    (object) => object?.kind === 'Application' && object.metadata.name === 'cloudlab-apps',
  )
  expect(app?.spec).toMatchObject({
    source: {
      path: 'kubernetes/apps',
      targetRevision: 'main',
      helm: { valuesObject: { enabled: true, bitwarden: { enabled: true, smtpEgress: true } } },
    },
    destination: { server: 'https://kubernetes.default.svc', namespace: 'media' },
    syncPolicy: { automated: { selfHeal: true, prune: true } },
  })
  expect(app?.spec).not.toHaveProperty('source.helm.valuesObject.bitwarden.image')
})

test('new app workloads use pinned ARM64 images and no public ingress or dynamic PVC', () => {
  const values = Bun.YAML.parse(
    readFileSync(resolve(root, 'kubernetes/apps/values.yaml'), 'utf8'),
  ) as {
    homeAssistant: { image: string }
    bitwarden: { image: string }
    n8n: { image: string }
  }
  for (const image of [values.homeAssistant.image, values.bitwarden.image, values.n8n.image]) {
    expect(image).toMatch(/@sha256:[a-f0-9]{64}$/)
  }
  const chart = readFileSync(resolve(root, 'kubernetes/apps/templates/resources.yaml'), 'utf8')
  expect(chart).not.toContain('kind: Ingress')
  expect(chart).not.toContain('kind: PersistentVolumeClaim')
  expect(chart).not.toContain('storageClassName:')
  expect(chart).not.toContain('hostNetwork:')
  expect(chart).not.toContain('hostPID:')
  expect(chart).not.toContain('docker.sock')
  expect(chart).not.toContain('privileged: true')
  expect(chart).toContain('claimName: media-config')
})

test('Bitwarden Lite requires official installation secrets and uses SQLite', () => {
  const missing = render({ 'bitwarden.enabled': true })
  expect(missing.status).not.toBe(0)
  expect(missing.stderr).toContain('sealed official installation ID')
  const result = spawnSync(
    'helm',
    [
      'template',
      'cloudlab-apps',
      'kubernetes/apps',
      '--set',
      'enabled=true',
      '--set',
      'bitwarden.enabled=true',
      '--set',
      'encryptedData.bitwarden.BW_INSTALLATION_ID=test-id',
      '--set',
      'encryptedData.bitwarden.BW_INSTALLATION_KEY=test-key',
    ],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  )
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('BW_DB_PROVIDER')
  expect(result.stdout).toContain('value: sqlite')
  expect(result.stdout).toContain('vault.db')
  expect(result.stdout).not.toContain('POSTGRES')
  expect(result.stdout).not.toContain('sqlserver')
})

test('Bitwarden SMTP adds only an opt-in egress rule ahead of the existing boundary', () => {
  const values = {
    'bitwarden.enabled': true,
    'encryptedData.bitwarden.BW_INSTALLATION_ID': 'test-id',
    'encryptedData.bitwarden.BW_INSTALLATION_KEY': 'test-key',
  }
  const disabled = render(values)
  expect(disabled.status).toBe(0)
  expect(disabled.stdout).not.toContain('name: bitwarden-smtp-egress')

  const enabled = render({ ...values, 'bitwarden.smtpEgress': true })
  expect(enabled.status).toBe(0)
  const objects = Bun.YAML.parse(enabled.stdout) as ({
    kind: string
    metadata: { name: string; namespace: string }
    spec: { order?: number; ingress?: unknown; egress?: unknown[] }
  } | null)[]
  const policy = objects.find((object) => object?.metadata.name === 'bitwarden-smtp-egress')
  const boundary = objects.find(
    (object) => object?.kind === 'NetworkPolicy' && object.metadata.name === 'bitwarden',
  )
  expect(policy).toMatchObject({
    kind: 'NetworkPolicy',
    metadata: { namespace: 'media' },
    spec: {
      order: 4,
      selector: "cloudlab-app == 'bitwarden'",
      types: ['Egress'],
      egress: [
        {
          action: 'Allow',
          protocol: 'TCP',
          destination: {
            nets: ['0.0.0.0/0'],
            notNets: expect.arrayContaining(['10.0.0.0/8', '100.64.0.0/10', '169.254.0.0/16']),
            ports: [465],
          },
        },
      ],
    },
  })
  expect(policy?.spec).not.toHaveProperty('ingress')
  expect(boundary?.spec.order).toBe(5)
  expect(boundary?.spec.egress?.at(-1)).toEqual({ action: 'Deny' })
})

test('n8n requires a sealed encryption key and workflow definitions contain no plaintext credentials', () => {
  const missing = render({ 'n8n.enabled': true })
  expect(missing.status).not.toBe(0)
  expect(missing.stderr).toContain('sealed encryption key')
  const result = spawnSync(
    'helm',
    [
      'template',
      'cloudlab-apps',
      'kubernetes/apps',
      '--set',
      'enabled=true',
      '--set',
      'n8n.enabled=true',
      '--set',
      'encryptedData.n8n.N8N_ENCRYPTION_KEY=test-key',
      '--set',
      'encryptedData.n8n.DISCORD_WEBHOOK_URL=test-discord',
      '--set',
      'encryptedData.n8n.GITHUB_READ_TOKEN=test-github',
      '--set',
      'encryptedData.n8n.BACKUP_WEBHOOK_TOKEN=test-backup',
      '--set',
      'encryptedData.n8n.MEDIA_WEBHOOK_TOKEN=test-media',
      '--set',
      'encryptedData.n8n.HOMEASSISTANT_WEBHOOK_TOKEN=test-ha',
    ],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  )
  expect(result.status).toBe(0)
  expect(result.stdout).toContain('n8n-workflows')
  expect(result.stdout).toContain('N8N_ENCRYPTION_KEY')
  expect(result.stdout).toContain('cloudlab-app: n8n')
  expect(result.stdout).not.toContain('kind: Role')
  expect(result.stdout).not.toContain('kind: RoleBinding')
  expect(result.stdout).not.toContain('kind: ServiceAccount')
  expect(result.stdout).toContain('automountServiceAccountToken: false')
  expect(result.stdout).not.toContain('docker.sock')
  const objects = Bun.YAML.parse(result.stdout) as ({
    kind: string
    metadata: { name: string }
    spec?: { egress?: { destination?: unknown; ports?: unknown }[] }
  } | null)[]
  const n8nPolicy = objects.find(
    (object) => object?.kind === 'NetworkPolicy' && object.metadata.name === 'n8n',
  )
  expect(n8nPolicy).toBeDefined()
  for (const rule of n8nPolicy?.spec?.egress ?? []) {
    expect(rule).not.toHaveProperty('ports')
  }

  const workflowDir = resolve(root, 'kubernetes/apps/workflows')
  const workflowFiles = readdirSync(workflowDir).sort()
  expect(workflowFiles).toHaveLength(6)
  for (const file of workflowFiles) {
    const json = JSON.parse(readFileSync(resolve(workflowDir, file), 'utf8')) as {
      active: boolean
      nodes: { parameters: Record<string, unknown> }[]
    }
    expect(json.active).toBe(false)
    const text = JSON.stringify(json.nodes)
    expect(text).not.toMatch(/(password|secret|token)\s*[:=]\s*[A-Za-z0-9+/=_-]{8,}/i)
  }
})

test('Tailnet ingress chart exposes all four administration hostnames only', () => {
  const result = spawnSync(
    'helm',
    ['template', 'cloudlab-tailscale', 'kubernetes/tailscale', '--set', 'enabled=true'],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  )
  expect(result.status).toBe(0)
  for (const host of ['homeassistant', 'bitwarden', 'n8n']) {
    expect(result.stdout).toContain(`name: ${host}`)
  }
  expect(result.stdout).not.toContain('tailscale.com/funnel:')
  expect(result.stdout).not.toContain('kind: LoadBalancer')
})
