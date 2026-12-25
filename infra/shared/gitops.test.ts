import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'
import { activationPatch, readRootApplication } from './gitops.js'

const root = resolve(__dirname, '../..')
function render(values: Record<string, unknown> = {}) {
  return spawnSync(
    'helm',
    [
      'template',
      'cloudlab-platform',
      'kubernetes/gitops',
      '--set',
      'repoURL=ssh://git@github.com/example/cloudlab.git',
      '--values',
      '-',
    ],
    { cwd: root, encoding: 'utf8', input: JSON.stringify(values), timeout: 30000 },
  )
}

function applicationsOnly(output: string) {
  return (Bun.YAML.parse(output) as { kind: string }[]).filter((doc) => doc?.kind === 'Application')
}

test('GitHub SSH additions only apply to the Argo repo server', () => {
  const result = render()
  expect(result.status).toBe(0)
  const documents = Bun.YAML.parse(result.stdout) as { kind: string; spec: unknown }[]
  const policy = documents.find((doc) => doc?.kind === 'NetworkPolicy')
  expect(policy?.spec).toEqual({
    podSelector: { matchLabels: { 'app.kubernetes.io/name': 'argocd-repo-server' } },
    policyTypes: ['Egress'],
    egress: [
      {
        ports: [{ protocol: 'TCP', port: 22 }],
        to: ['20.208.89.80/28', '20.208.91.0/28', '20.250.119.67/32'].map((cidr) => ({
          ipBlock: { cidr },
        })),
      },
    ],
  })
})

test('Root GitOps chart tracks main even with an old revision override and prunes automatically', () => {
  const result = render({ revision: 'a'.repeat(40) })
  expect(result.status).toBe(0)
  const applications = z
    .array(
      z.object({
        kind: z.literal('Application'),
        metadata: z.object({ name: z.string(), namespace: z.literal('argocd') }),
        spec: z.object({
          source: z.object({
            repoURL: z.string(),
            targetRevision: z.string(),
            helm: z.object({ valuesObject: z.record(z.string(), z.unknown()) }).optional(),
          }),
          syncPolicy: z.object({
            automated: z.object({ selfHeal: z.literal(true), prune: z.literal(true) }),
          }),
        }),
      }),
    )
    .parse(applicationsOnly(result.stdout))
  expect(applications.map((application) => application.metadata.name).sort()).toEqual([
    'cloudlab-metrics-server',
    'cloudlab-sealed-secrets',
    'cloudlab-smb-csi',
    'cloudlab-smb-rbac',
  ])
  const rbac = applications.find((application) => application.metadata.name === 'cloudlab-smb-rbac')
  expect(rbac?.spec.source.targetRevision).toBe('main')
})

test('Root GitOps chart installs the ARM64 Metrics API for Freelens resource views', () => {
  const result = render()
  expect(result.status).toBe(0)
  const applications = z
    .array(
      z.object({
        kind: z.literal('Application'),
        metadata: z.object({ name: z.string(), namespace: z.literal('argocd') }),
        spec: z.object({
          source: z.object({
            repoURL: z.string(),
            chart: z.string().optional(),
            targetRevision: z.string(),
            helm: z
              .object({
                releaseName: z.string().optional(),
                valuesObject: z.record(z.string(), z.unknown()).optional(),
              })
              .optional(),
          }),
        }),
      }),
    )
    .parse(applicationsOnly(result.stdout))
  const metrics = applications.find(
    (application) => application.metadata.name === 'cloudlab-metrics-server',
  )
  expect(metrics?.spec.source.repoURL).toBe('https://kubernetes-sigs.github.io/metrics-server/')
  expect(metrics?.spec.source.chart).toBe('metrics-server')
  expect(metrics?.spec.source.targetRevision).toBe('3.14.0')
  expect(metrics?.spec.source.helm?.valuesObject).toMatchObject({
    replicas: 1,
    apiService: { create: true, insecureSkipTLSVerify: true },
    nodeSelector: { 'kubernetes.io/arch': 'arm64', 'kubernetes.io/os': 'linux' },
  })
})

test('Git image pins replace stale media image overrides without changing other containers', () => {
  const imagePin = z.object({ image: z.string() })
  const images = z
    .object({ scryer: imagePin, singBox: imagePin })
    .parse(JSON.parse(readFileSync(resolve(root, 'kubernetes/gitops/media-images.json'), 'utf8')))
  const resource = (name: string, container: string) => ({
    kind: 'Pod',
    metadata: { name },
    spec: {
      containers: [
        { name: 'other', image: 'untouched' },
        { name: container, image: 'stale' },
      ],
    },
  })
  const result = render({
    mediaOwnership: {
      enabled: true,
      values: {
        enabled: true,
        resources: [resource('scryer', 'scryer'), resource('cloudlab-vpn', 'vpn')],
      },
    },
  })
  expect(result.status).toBe(0)
  const applications = z
    .array(z.object({ spec: z.object({ source: z.record(z.string(), z.unknown()) }) }))
    .parse(applicationsOnly(result.stdout))
  const media = applications.find(({ spec }) => spec.source.path === 'kubernetes/media-owned')
  expect(media?.spec.source).toMatchObject({
    targetRevision: 'main',
    helm: {
      valuesObject: {
        resources: [
          ['scryer', images.scryer.image],
          ['vpn', images.singBox.image],
        ].map(([name, image]) => ({
          spec: {
            containers: [
              { name: 'other', image: 'untouched' },
              { name, image },
            ],
          },
        })),
      },
    },
  })
})

test('SMB chart requires private sealed inputs and retains statically prebound encrypted shares', () => {
  const values = {
    writer: {
      source: '//example-writer/share',
      volumeHandle: 'example#writer#share',
      encryptedData: { username: 'TEST-ONLY', password: 'TEST-ONLY' },
    },
    reader: {
      source: '//example-reader/share',
      volumeHandle: 'example#reader#share',
      encryptedData: { username: 'TEST-ONLY', password: 'TEST-ONLY' },
    },
  }
  const result = spawnSync(
    'helm',
    ['template', 'cloudlab-storage', 'kubernetes/storage', '--values', '-'],
    { cwd: root, encoding: 'utf8', input: JSON.stringify(values), timeout: 30000 },
  )
  expect(result.status).toBe(0)
  const objects = z
    .array(
      z.object({
        kind: z.string(),
        spec: z.record(z.string(), z.unknown()),
      }),
    )
    .parse(
      z
        .array(z.unknown())
        .parse(Bun.YAML.parse(result.stdout))
        .filter((value) => value !== null),
    )
  for (const object of objects.filter((object) => object.kind === 'PersistentVolume')) {
    expect(object.spec.persistentVolumeReclaimPolicy).toBe('Retain')
    expect(object.spec.storageClassName).toBe('')
    expect(object.spec.mountOptions).toContain('seal')
  }
  expect(objects.filter((object) => object.kind === 'SealedSecret')).toHaveLength(2)
  expect(objects.filter((object) => object.kind === 'PersistentVolumeClaim')).toHaveLength(2)
})

const repository = 'ssh://git@github.com/example/cloudlab.git'
function installedRoot(components: Record<string, unknown> = {}) {
  return JSON.stringify({
    metadata: { resourceVersion: '42' },
    spec: {
      project: 'cloudlab',
      syncPolicy: { automated: { selfHeal: true, prune: true } },
      source: {
        repoURL: repository,
        targetRevision: 'main',
        path: 'kubernetes/gitops',
        helm: { valuesObject: { repoURL: repository, ...components } },
      },
    },
  })
}

test('Updating backup changes only backup and checks the live root version first', () => {
  const current = readRootApplication(
    installedRoot({
      storage: { enabled: true },
      backup: { enabled: true, chartVersion: 'pinned', values: { old: true } },
      apps: { enabled: true },
      mediaOwnership: { enabled: true },
      futureComponent: { enabled: true },
    }),
    repository,
  )
  const values = { schedule: '30 3 * * *' }
  expect(activationPatch(current, { backup: values }).patch).toEqual([
    { op: 'test', path: '/metadata/resourceVersion', value: '42' },
    {
      op: 'add',
      path: '/spec/source/helm/valuesObject/backup',
      value: { enabled: true, values },
    },
  ])
})

test('Rotating runner credentials retains the independently prepared router', () => {
  const router = { apply: false }
  const current = readRootApplication(
    installedRoot({ githubRunners: { enabled: true, values: { router } } }),
    repository,
  )
  const credentials = { encryptedData: { github_app_id: 'sealed' } }
  const update = (values: Record<string, unknown>) =>
    activationPatch(current, { githubRunners: values }).components.githubRunners
  expect(update(credentials)).toEqual({ enabled: true, values: { ...credentials, router } })
  expect(update({ ...credentials, router: { apply: true } })).toMatchObject({
    values: { router: { apply: true } },
  })
})

test('Bootstrap respects storage dependencies and rejects a different installed root', () => {
  expect(() => readRootApplication(installedRoot(), 'another-repo')).toThrow('Unexpected root')
  const paused = JSON.parse(installedRoot())
  paused.spec.syncPolicy.automated.enabled = false
  expect(() => readRootApplication(JSON.stringify(paused), repository)).toThrow('auto-sync')
  const empty = readRootApplication('', repository)
  expect(() => activationPatch(empty, { backup: {} })).toThrow('storage')
  const disabled = readRootApplication(installedRoot({ storage: { enabled: false } }), repository)
  expect(() => activationPatch(disabled, { apps: {} })).toThrow('storage')
  expect(activationPatch(empty, { storage: {}, backup: {} })).toEqual({
    components: {
      storage: { enabled: true, values: {} },
      backup: { enabled: true, values: {} },
    },
  })
})

test('Private configuration cannot pin chart versions or shadow monitoring defaults', () => {
  const values = { encryptedData: {}, beszelEncryptedData: {}, chart: { clusterName: 'stale' } }
  const current = readRootApplication(
    installedRoot({ observability: { enabled: true, chartVersion: 'old', values } }),
    repository,
  )
  expect(activationPatch(current, { observability: values }).components.observability).toEqual({
    enabled: true,
    values: { encryptedData: {}, beszelEncryptedData: {} },
  })
  const result = render({
    observability: { enabled: true, values },
    robusta: { enabled: true, values },
  })
  expect(result.status).toBe(0)
  const apps = Bun.YAML.parse(result.stdout) as {
    metadata: { name: string }
    spec: { source: { helm: { valuesObject: unknown } } }
  }[]
  for (const component of ['observability', 'robusta']) {
    const app = apps.find((item) => item.metadata.name === `cloudlab-${component}`)
    const expected = JSON.parse(
      readFileSync(resolve(root, `kubernetes/gitops/${component}-values.json`), 'utf8'),
    )
    if (component === 'observability') {
      const cpu = Bun.YAML.parse(
        readFileSync(resolve(root, 'kubernetes/gitops/cpu-throttling.yaml'), 'utf8'),
      ) as {
        defaultRules: { disabled: Record<string, boolean> }
        additionalPrometheusRulesMap: object
      }
      Object.assign(expected.defaultRules.disabled, cpu.defaultRules.disabled)
      expected.additionalPrometheusRulesMap = cpu.additionalPrometheusRulesMap
    }
    expect(app?.spec.source.helm.valuesObject).toEqual(expected)
  }
})

test('Every enabled application syncs automatically and Git sources follow main', () => {
  const component = { enabled: true, values: {} }
  const result = render({
    revision: 'a'.repeat(40),
    apps: component,
    storage: component,
    backup: component,
    publicIngress: component,
    observability: component,
    robusta: component,
    mediaOwnership: component,
    tailscale: component,
    githubRunners: {
      enabled: true,
      values: {
        apiServerIps: ['192.0.2.1'],
        encryptedData: { github_app_id: 'sealed' },
        githubAppSecretName: 'fixture-github-app',
        repositories: {
          example: { url: 'https://github.com/example-owner/example-app', maxRunners: 4 },
        },
      },
    },
  })
  expect(result.status).toBe(0)
  const documents = Bun.YAML.parse(result.stdout) as {
    kind: string
    spec: {
      source: { path?: string; targetRevision: string; repoURL: string }
      syncPolicy: unknown
    }
  }[]
  const paths = []
  for (const doc of documents) {
    if (doc?.kind !== 'Application') continue
    const { source, syncPolicy } = doc.spec
    expect(syncPolicy).toMatchObject({ automated: { selfHeal: true, prune: true } })
    expect(syncPolicy).not.toMatchObject({ automated: { enabled: false } })
    if (source.path) {
      paths.push(source.path)
      expect(source.repoURL).toBe(repository)
      expect(source.targetRevision).toBe('main')
    }
  }
  expect(paths.sort()).toEqual([
    'kubernetes/apps',
    'kubernetes/backup',
    'kubernetes/github-runners',
    'kubernetes/media-owned',
    'kubernetes/observability',
    'kubernetes/public-ingress',
    'kubernetes/robusta',
    'kubernetes/smb-rbac',
    'kubernetes/storage',
    'kubernetes/tailscale',
  ])
})
