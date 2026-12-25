import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { activationPatch, type Component, readRootApplication } from '../infra/shared/gitops.js'
import { assertKubeconfigBinding } from '../infra/shared/kubernetes.js'
import { privateFile, verifyRuntime } from '../infra/shared/runtime.js'
import { deploymentDomain, deploymentLabelPrefix, loadSettings } from '../infra/shared/settings.js'

const root = resolve(__dirname, '..')
const dir = resolve(homedir(), '.config/cloudlab')
const options = process.argv.slice(2)
if (options.includes('--help')) {
  console.log(`Push changes to main for automatic deployment. This command is for private settings only.
Usage: cloudlab gitops configure [private-settings] (--bootstrap | components) [--dry-run]
Use --bootstrap once to create the root Application on a new cluster.
Components: --storage --media --backup --apps --ingress --tailscale --observability
            --robusta --github-runners [--runner-router]
Use --media --replacement after preparing replacement values.
On an installed root only selected components change. --dry-run uses server validation.`)
  process.exit(0)
}
const settingsPath = options[0]?.startsWith('--') ? undefined : options.shift()
const bootstrap = options.includes('--bootstrap')
const componentsRequested = options.some((arg) => !['--bootstrap', '--dry-run'].includes(arg))
if (bootstrap === componentsRequested) {
  console.error('Push to main for deployments. Choose private components or --bootstrap for setup.')
  process.exit(2)
}
const files = {
  '--storage': ['storage', 'smb-storage'],
  '--backup': ['backup', 'backup'],
  '--apps': ['apps', 'apps'],
  '--observability': ['observability', 'observability'],
  '--tailscale': ['tailscale', 'tailscale'],
} as const
const special = [
  '--bootstrap',
  '--robusta',
  '--media',
  '--ingress',
  '--replacement',
  '--github-runners',
  '--runner-router',
  '--dry-run',
]
const dryRun = options.includes('--dry-run')
const replacement = options.includes('--replacement')
const withMedia = options.includes('--media')
const withIngress = options.includes('--ingress')
const withGithubRunners = options.includes('--github-runners')
const withRunnerRouter = options.includes('--runner-router')
if (
  options.some((option) => !Object.hasOwn(files, option) && !special.includes(option)) ||
  (replacement && !withMedia) ||
  (withRunnerRouter && !withGithubRunners)
) {
  throw new Error(
    'Select components to update. --replacement requires --media and --runner-router requires --github-runners.',
  )
}
const settings = loadSettings(privateFile(settingsPath ?? resolve(dir, 'settings.json'), root))
const changes: Partial<Record<Component, Record<string, unknown>>> = {}
const readValues = (name: string) =>
  z
    .record(z.string(), z.unknown())
    .parse(JSON.parse(readFileSync(privateFile(resolve(dir, `${name}-values.json`), root), 'utf8')))
const keys = z
  .object({ repoURL: z.string(), installedInCluster: z.literal(true) })
  .parse(
    JSON.parse(readFileSync(privateFile(resolve(dir, 'gitops-key-review.json'), root), 'utf8')),
  )
const foundation = z
  .object({ clusterId: z.string() })
  .parse(
    JSON.parse(readFileSync(privateFile(resolve(dir, 'foundation-review.json'), root), 'utf8')),
  )
function run(binary: string, args: string[], input?: string, timeout = 90000) {
  const result = spawnSync(binary, args, {
    cwd: root,
    input,
    encoding: 'utf8',
    timeout,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, SUPPRESS_LABEL_WARNING: 'True' },
  })
  if (result.error || result.status !== 0)
    throw new Error('Private configuration failed. Diagnostics withheld.')
  return result.stdout
}
const revision = run('git', ['rev-parse', 'HEAD']).trim()
if (
  !/^[a-f0-9]{40}$/.test(revision) ||
  run('git', ['branch', '--show-current']).trim() !== 'main' ||
  run('git', ['ls-remote', '--heads', 'origin', 'main']).split(/\s+/)[0] !== revision
) {
  throw new Error('Configure private values from the latest published commit on main.')
}
const kubeconfig = privateFile(resolve(dir, 'kubeconfig'), root)
assertKubeconfigBinding(
  JSON.parse(run('kubectl', ['--kubeconfig', kubeconfig, 'config', 'view', '-o', 'json'])),
  foundation.clusterId,
  settings.oci.operatorProfile,
)
const current = readRootApplication(
  run('kubectl', [
    '--kubeconfig',
    kubeconfig,
    'get',
    'application/cloudlab-root',
    '-n',
    'argocd',
    '--ignore-not-found',
    '-o',
    'json',
  ]),
  keys.repoURL,
)
if (bootstrap && current) throw new Error('Root already installed. Push to main for deployments.')
if (!bootstrap && !current) throw new Error('Run gitops configure --bootstrap first.')
if (bootstrap || withIngress || options.includes('--storage') || replacement) {
  verifyRuntime(settings, 'cloudlab', root)
}
for (const [option, [component, file]] of Object.entries(files)) {
  if (options.includes(option)) changes[component] = readValues(file)
}
if (settings.deployment && changes.observability) {
  Object.assign(changes.observability, {
    domain: settings.deployment.domain,
    beszelUrl: `https://beszel.${settings.deployment.tailnetDomain}`,
    vcnCidr: settings.deployment.network.vcn,
  })
}
if (settings.deployment && changes.apps) {
  const bitwarden = z.record(z.string(), z.unknown()).parse(changes.apps.bitwarden ?? {})
  changes.apps.bitwarden = {
    ...bitwarden,
    domain: `bitwarden.${settings.deployment.tailnetDomain}`,
  }
}
if (options.includes('--robusta')) changes.robusta = { encryptedData: {} }
if (withIngress) {
  const stack = spawnSync('pulumi', ['stack', 'output', '--json', '--stack', 'dev'], {
    cwd: resolve(root, 'infra/cloudlab'),
    encoding: 'utf8',
    timeout: 60000,
  })
  if (stack.status !== 0) throw new Error('Pulumi stack outputs are unavailable.')
  const outputs = z
    .object({ publicSubnetId: z.string().min(1), nlbNsgId: z.string().min(1) })
    .passthrough()
    .parse(JSON.parse(stack.stdout))
  const images = z
    .object({ image: z.string().regex(/^docker\.io\/library\/traefik@sha256:[a-f0-9]{64}$/) })
    .passthrough()
    .parse(JSON.parse(readFileSync(resolve(root, 'kubernetes/ingress/qualification.json'), 'utf8')))
  const existing =
    current?.values.publicIngress || existsSync(resolve(dir, 'public-ingress-values.json'))
      ? readValues('public-ingress')
      : {}
  changes.publicIngress = {
    ...existing,
    enabled: true,
    domain: deploymentDomain(settings),
    vcnCidr: settings.deployment?.network.vcn,
    proxyCidrs: settings.deployment?.proxyCidrs,
    acmeEmail: settings.oci.alertRecipient,
    image: images.image,
    publicHosts: ['plex'],
    adminHosts: [],
    nlb: { subnetId: outputs.publicSubnetId, nsgId: outputs.nlbNsgId },
  }
}
if (changes.tailscale) {
  z.object({
    encryptedData: z.object({
      client_id: z.string().min(1),
      client_secret: z.string().min(1),
    }),
  }).parse(changes.tailscale)
}
const runnerRouter = z
  .object({
    githubMonthlyUsd: z.string().regex(/^[1-9]\d*(?:\.\d{1,2})?$/),
    sengiMonthlyCredits: z.number().int().positive(),
    sengiConnectedAt: z.iso.datetime(),
    buildpulseMonthlyCredits: z.number().int().positive(),
    buildpulseConnectedAt: z.iso.datetime(),
    ubicloudMonthlyCredits: z.number().int().positive(),
    ubicloudConnectedAt: z.iso.datetime(),
    name: z.string().min(1),
    repository: z.string().min(1),
    runnerLabel: z.string().min(1),
    apply: z.boolean(),
    freeOnlyConfirmed: z.boolean(),
    encryptedData: z.object({
      GITHUB_REPO_TOKEN: z.string().min(1),
      GITHUB_BILLING_TOKEN: z.string().min(1),
    }),
  })
  .refine(({ apply, freeOnlyConfirmed }) => !apply || freeOnlyConfirmed, {
    message: 'Confirm both providers stop at the free allowance before enabling live writes.',
  })
if (withGithubRunners) {
  const sealed = z
    .object({
      githubAppSecretName: z.string().min(1),
      repositories: z.record(
        z.string(),
        z.object({ url: z.url(), maxRunners: z.number().int().min(1).max(4) }),
      ),
      encryptedData: z.object({
        github_app_id: z.string().min(1),
        github_app_installation_id: z.string().min(1),
        github_app_private_key: z.string().min(1),
      }),
    })
    .parse(readValues('github-runners'))
  for (const { url } of Object.values(sealed.repositories)) {
    const repository = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(
      url,
    )?.[1]
    if (!repository) throw new Error('Review the private ARC repository URL.')
    z.object({ private: z.literal(true), full_name: z.literal(repository) }).parse(
      JSON.parse(run('gh', ['api', `repos/${repository}`])),
    )
  }
  const slices = z
    .object({
      items: z
        .array(z.object({ endpoints: z.array(z.object({ addresses: z.array(z.ipv4()) })) }))
        .min(1),
    })
    .parse(
      JSON.parse(
        run('kubectl', [
          '--kubeconfig',
          kubeconfig,
          'get',
          'endpointslices',
          '-n',
          'default',
          '-l',
          'kubernetes.io/service-name=kubernetes',
          '-o',
          'json',
        ]),
      ),
    )
  const apiServerIps = [
    ...new Set(slices.items.flatMap((slice) => slice.endpoints.flatMap((e) => e.addresses))),
  ].sort()
  if (!apiServerIps.length) throw new Error('No Kubernetes API endpoint addresses were found.')
  changes.githubRunners = { apiServerIps, ...sealed }
  if (withRunnerRouter)
    changes.githubRunners.router = runnerRouter.parse(readValues('runner-router'))
}
let mediaValuesPath = resolve(dir, 'media-ownership-values.json')
if (replacement) {
  const readPrivate = (name: string) => readFileSync(privateFile(resolve(dir, name), root), 'utf8')
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const review = z
    .object({
      reviewedAt: z.iso.datetime({ offset: true }),
      sourceSha256: z.hash('sha256'),
      valuesSha256: z.hash('sha256'),
      workerInstanceId: z.string().min(1),
      nodeName: z.string().min(1),
      bootId: z.string().min(1),
    })
    .parse(JSON.parse(readPrivate('media-ownership-replacement-review.json')))
  mediaValuesPath = privateFile(resolve(dir, 'media-ownership-replacement-values.json'), root)
  if (
    Date.now() < Date.parse(review.reviewedAt) ||
    Date.now() - Date.parse(review.reviewedAt) > 60 * 60_000 ||
    hash(readPrivate('media-ownership-values.json')) !== review.sourceSha256 ||
    hash(readFileSync(mediaValuesPath, 'utf8')) !== review.valuesSha256
  )
    throw new Error('Replacement media values changed or their review is stale.')
  const nodes = z
    .object({
      items: z
        .array(
          z.object({
            metadata: z.object({ name: z.string() }),
            spec: z.object({ providerID: z.string() }),
            status: z.object({
              nodeInfo: z.object({ bootID: z.string() }),
              conditions: z.array(z.object({ type: z.string(), status: z.string() })),
            }),
          }),
        )
        .length(1),
    })
    .parse(JSON.parse(run('kubectl', ['--kubeconfig', kubeconfig, 'get', 'nodes', '-o', 'json'])))
  const node = nodes.items[0]
  if (
    !node ||
    node.metadata.name !== review.nodeName ||
    node.spec.providerID !== review.workerInstanceId ||
    node.status.nodeInfo.bootID !== review.bootId ||
    !node.status.conditions.some((item) => item.type === 'Ready' && item.status === 'True')
  )
    throw new Error('The reviewed worker is no longer the sole Ready node.')
}
if (withMedia) {
  changes.mediaOwnership = JSON.parse(readFileSync(privateFile(mediaValuesPath, root), 'utf8'))
}
const { components, patch } = activationPatch(current, changes)
const kubectl = (args: string[], input?: string) =>
  run('kubectl', ['--kubeconfig', kubeconfig, ...args], input)
if (patch) {
  const temp = mkdtempSync(resolve(dir, 'gitops-patch-'))
  try {
    const file = resolve(temp, 'changes.json')
    writeFileSync(file, JSON.stringify(patch), { mode: 0o600 })
    const args = [
      'patch',
      'application/cloudlab-root',
      '-n',
      'argocd',
      '--type=json',
      '--patch-file',
      file,
    ]
    kubectl([...args, '--dry-run=server'])
    if (!dryRun) kubectl(args)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
} else {
  const project = {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'AppProject',
    metadata: { name: 'cloudlab', namespace: 'argocd' },
    spec: {
      sourceRepos: [
        keys.repoURL,
        'https://bitnami.github.io/sealed-secrets',
        'https://raw.githubusercontent.com/kubernetes-csi/csi-driver-smb/master/charts',
        'https://prometheus-community.github.io/helm-charts',
        'https://pkgs.tailscale.com/helmcharts',
        'https://robusta-charts.storage.googleapis.com',
        'https://kubernetes-sigs.github.io/metrics-server/',
        'ghcr.io/actions/actions-runner-controller-charts',
      ],
      destinations: [
        'argocd',
        'kube-system',
        'media',
        'ingress',
        'observability',
        'robusta',
        'tailscale',
        'arc-systems',
        'arc-runners',
      ].map((namespace) => ({
        namespace,
        server: 'https://kubernetes.default.svc',
      })),
      clusterResourceWhitelist: [
        { group: '', kind: 'Namespace' },
        { group: 'networking.k8s.io', kind: 'IngressClass' },
        { group: 'tailscale.com', kind: 'ProxyClass' },
        { group: 'apiextensions.k8s.io', kind: 'CustomResourceDefinition' },
        { group: 'admissionregistration.k8s.io', kind: 'MutatingWebhookConfiguration' },
        { group: 'admissionregistration.k8s.io', kind: 'ValidatingWebhookConfiguration' },
        { group: 'rbac.authorization.k8s.io', kind: 'ClusterRole' },
        { group: 'rbac.authorization.k8s.io', kind: 'ClusterRoleBinding' },
        { group: 'storage.k8s.io', kind: 'CSIDriver' },
        { group: '', kind: 'PersistentVolume' },
        { group: 'apiregistration.k8s.io', kind: 'APIService' },
        { group: 'scheduling.k8s.io', kind: 'PriorityClass' },
      ],
      namespaceResourceBlacklist: [{ group: 'autoscaling', kind: 'HorizontalPodAutoscaler' }],
    },
  }
  const application = {
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Application',
    metadata: {
      name: 'cloudlab-root',
      namespace: 'argocd',
      labels: { [`${deploymentLabelPrefix(settings)}/owner`]: 'bootstrap' },
    },
    spec: {
      revisionHistoryLimit: 1,
      project: 'cloudlab',
      source: {
        repoURL: keys.repoURL,
        targetRevision: 'main',
        path: 'kubernetes/gitops',
        helm: {
          valuesObject: { repoURL: keys.repoURL, ...components },
        },
      },
      destination: { server: 'https://kubernetes.default.svc', namespace: 'argocd' },
      syncPolicy: { automated: { selfHeal: true, prune: true } },
    },
  }
  const manifest = JSON.stringify({ apiVersion: 'v1', kind: 'List', items: [project, application] })
  const args = ['apply', '--server-side', '--field-manager=cloudlab-bootstrap', '-f', '-']
  kubectl([...args, '--dry-run=server'], manifest)
  if (!dryRun) kubectl(args, manifest)
}
if (dryRun) {
  console.log('Server dry run passed. No changes applied.')
  process.exit(0)
}
if (changes.publicIngress) {
  writeFileSync(
    resolve(dir, 'public-ingress-values.json'),
    `${JSON.stringify(changes.publicIngress, null, 2)}\n`,
    { mode: 0o600 },
  )
}
const active: Record<string, unknown> = { ...current?.values, ...components }
const enabled = (key: string) =>
  z.object({ enabled: z.literal(true) }).safeParse(active[key]).success
run(
  'kubectl',
  [
    '--kubeconfig',
    kubeconfig,
    'wait',
    '--for=jsonpath={.status.sync.comparedTo.source.targetRevision}=main',
    'application/cloudlab-root',
    '-n',
    'argocd',
    '--timeout=180s',
  ],
  undefined,
  210000,
)
writeFileSync(
  resolve(dir, 'gitops-root-review.json'),
  `${JSON.stringify(
    {
      reviewedAt: new Date().toISOString(),
      targetRevision: 'main',
      sourceRepo: keys.repoURL,
      rootBootstrapOwned: true,
      automaticPruning: true,
      syncedPlatformVerified: false,
      mediaAppsEnabled: enabled('mediaOwnership'),
      observabilityEnabled: enabled('observability'),
      robustaEnabled: enabled('robusta'),
      githubRunnersEnabled: enabled('githubRunners'),
      cloudResourceProvisioningEnabled: false,
    },
    null,
    2,
  )}\n`,
  { mode: 0o600 },
)
console.log('Root configuration saved. Argo CD tracks main automatically. Check sync and health.')
