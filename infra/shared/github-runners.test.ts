import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'

const root = resolve(__dirname, '../..')

type Manifest = {
  kind: string
  metadata: { name: string; namespace?: string; labels?: Record<string, string> }
  spec?: Record<string, unknown>
  value?: number
  preemptionPolicy?: string
}

type ArcValues = {
  enabled?: boolean
  flags?: { watchSingleNamespace: string }
  image?: { tag: string }
  githubConfigUrl?: string
  maxRunners?: number
  template?: {
    spec: {
      containers: { image: string; resources: { limits: Record<string, string> } }[]
    }
  }
}

function render(chart: string, args: string[]) {
  const result = spawnSync('helm', ['template', 'test', chart, ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 30000,
  })
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
  return (Bun.YAML.parse(result.stdout) as (Manifest | null)[]).filter(
    (item): item is Manifest => item !== null,
  )
}

test('root GitOps declares token-free, bounded ARC runners for both private repositories', () => {
  const objects = render('kubernetes/gitops', [
    '--set',
    'repoURL=https://example.com/cloudlab,githubRunners.enabled=true',
    '--set',
    'githubRunners.values.apiServerIps={10.42.0.10}',
    '--set',
    'githubRunners.values.encryptedData.github_app_id=sealed',
  ])
  const app = (name: string) =>
    objects.find((item) => item.kind === 'Application' && item.metadata.name === name)?.spec as {
      source: { repoURL: string; targetRevision: string; helm: { valuesObject: ArcValues } }
      destination: { namespace: string }
    }
  const controller = app('cloudlab-arc-controller')
  const scaleSet = app('cloudlab-arc-example-app')
  expect(controller.source.targetRevision).toBe(scaleSet.source.targetRevision)
  expect(controller.source.helm.valuesObject.flags?.watchSingleNamespace).toBe('arc-runners')
  expect(controller.source.helm.valuesObject.image?.tag).toMatch(/@sha256:[a-f0-9]{64}$/)

  const runners = scaleSet.source.helm.valuesObject
  expect(scaleSet.destination.namespace).toBe('arc-runners')
  expect(runners.githubConfigUrl).toBe('https://github.com/REPLACE_OWNER/example-app')
  expect(runners.maxRunners).toBeLessThanOrEqual(4)
  expect(runners).not.toHaveProperty('containerMode')
  expect(runners.template?.spec).toMatchObject({
    automountServiceAccountToken: false,
    priorityClassName: 'cloudlab-ci-runner',
    nodeSelector: { 'kubernetes.io/arch': 'arm64' },
  })
  expect(runners.template?.spec.containers[0]?.image).toMatch(/@sha256:[a-f0-9]{64}$/)
  expect(runners.template?.spec.containers[0]?.resources.limits).toHaveProperty('ephemeral-storage')

  const cloudlab = app('cloudlab-arc-cloudlab').source.helm.valuesObject
  expect(cloudlab).toMatchObject({
    githubConfigUrl: 'https://github.com/REPLACE_OWNER/cloudlab',
    runnerScaleSetName: 'cloudlab-oke',
    minRunners: 0,
    maxRunners: 1,
    template: {
      spec: {
        automountServiceAccountToken: false,
        initContainers: [{ name: 'verify-arm64' }, { name: 'restic' }],
        containers: [{ volumeMounts: [{ mountPath: '/tools', readOnly: true }] }],
      },
    },
  })
  expect(runners.template?.spec).not.toHaveProperty('initContainers')
  const config = app('cloudlab-github-runners-config').source.helm.valuesObject
  expect(config).toMatchObject({ enabled: true, apiServerIps: ['10.42.0.10'] })

  const failure = spawnSync(
    'helm',
    ['template', 'test', 'kubernetes/gitops', '--set', 'repoURL=x,githubRunners.enabled=true'],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  )
  expect(failure.status).not.toBe(0)
})

test('runner namespaces deny claims, Kubernetes API, node, VCN and metadata access', () => {
  const objects = render('kubernetes/github-runners', [
    '--set',
    'enabled=true,apiServerIps={10.42.0.10},encryptedData.github_app_id=sealed',
  ])
  const namespace = (name: string) =>
    objects.find((item) => item.kind === 'Namespace' && item.metadata.name === name)?.metadata
      .labels?.['pod-security.kubernetes.io/enforce']
  expect(namespace('arc-systems')).toBe('restricted')
  expect(namespace('arc-runners')).toBe('baseline')

  for (const quota of objects.filter((item) => item.kind === 'ResourceQuota')) {
    expect(quota.spec).toMatchObject({
      hard: { persistentvolumeclaims: '0', 'services.loadbalancers': '0' },
    })
  }
  const priority = objects.find((item) => item.kind === 'PriorityClass')
  expect(priority?.value).toBeLessThan(0)
  expect(priority?.preemptionPolicy).toBe('Never')

  const policy = (namespace: string) =>
    objects.find((item) => item.kind === 'NetworkPolicy' && item.metadata.namespace === namespace)
      ?.spec as { egress: { action: string; destination?: Record<string, unknown> }[] }
  const runnerEgress = policy('arc-runners').egress
  expect(runnerEgress.at(-1)?.action).toBe('Deny')
  for (const rule of runnerEgress.filter((item) => item.destination?.nets)) {
    expect(rule.destination?.nets).toEqual(['0.0.0.0/0'])
    expect(rule.destination?.notNets).toEqual(
      expect.arrayContaining(['10.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16']),
    )
  }
  expect(JSON.stringify(runnerEgress)).not.toContain('10.42.0.10')
  expect(JSON.stringify(policy('arc-systems').egress)).toContain('10.42.0.10/32')
})
