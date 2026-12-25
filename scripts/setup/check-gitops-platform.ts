import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { kubernetesVersion } from '../../infra/shared/safety.js'

const root = resolve(__dirname, '../..')
const dir = resolve(homedir(), '.config/cloudlab-example')

mkdirSync(dir, { recursive: true, mode: 0o700 })
const platformChart = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  chartSha256: z.hash('sha256'),
  values: z.unknown(),
})
const values = z
  .object({
    platform: z.object({
      sealed: platformChart,
      smb: platformChart,
    }),
  })
  .parse(Bun.YAML.parse(readFileSync(resolve(root, 'kubernetes/gitops/values.yaml'), 'utf8')))
const { sealed, smb } = values.platform
const charts = [
  {
    name: 'sealed-secrets',
    ...sealed,
    url: `https://github.com/bitnami/sealed-secrets/releases/download/helm-v${sealed.version}/sealed-secrets-${sealed.version}.tgz`,
  },
  {
    name: 'csi-driver-smb',
    ...smb,
    url: `https://raw.githubusercontent.com/kubernetes-csi/csi-driver-smb/master/charts/v${smb.version}/csi-driver-smb-${smb.version}.tgz`,
  },
]
const reports = []
const scratch = mkdtempSync(resolve(tmpdir(), 'cloudlab-platform-'))
try {
  const run = (binary: string, args: string[]) =>
    execFileSync(binary, args, {
      cwd: root,
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
    })
  for (const chart of charts) {
    const file = resolve(scratch, `${chart.name}.tgz`)
    run('curl', [
      '--fail',
      '--silent',
      '--show-error',
      '--location',
      '--max-time',
      '90',
      '--output',
      file,
      chart.url,
    ])
    if (createHash('sha256').update(readFileSync(file)).digest('hex') !== chart.chartSha256) {
      throw new Error('Pinned platform chart archive changed.')
    }
    const valuesFile = resolve(scratch, `${chart.name}.values.json`)
    writeFileSync(valuesFile, JSON.stringify(chart.values), { mode: 0o600 })
    const objects = z
      .array(
        z.object({
          kind: z.string(),
          metadata: z.object({ name: z.string() }),
          spec: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .parse(
        Bun.YAML.parse(
          run('helm', [
            'template',
            chart.name,
            file,
            '-n',
            'kube-system',
            '--kube-version',
            kubernetesVersion.slice(1),
            '--include-crds',
            '--values',
            valuesFile,
          ]),
        ),
      )
    const workloads = []
    for (const object of objects) {
      if (
        ['StorageClass', 'PersistentVolumeClaim', 'PersistentVolume', 'Ingress'].includes(
          object.kind,
        )
      ) {
        throw new Error('Platform chart contains unexpected storage/public ingress.')
      }
      if (object.kind === 'Service') {
        z.object({ type: z.literal('ClusterIP').optional() }).parse(object.spec)
      }
      if (object.kind === 'CSIDriver') {
        z.object({
          attachRequired: z.literal(false),
          volumeLifecycleModes: z.tuple([z.literal('Persistent')]),
        }).parse(object.spec)
      }
      if (!['Deployment', 'DaemonSet'].includes(object.kind)) continue
      const workload = z
        .object({
          replicas: z.literal(1).optional(),
          template: z.object({
            spec: z.object({
              nodeSelector: z.object({
                'kubernetes.io/arch': z.literal('arm64'),
                'kubernetes.io/os': z.literal('linux'),
              }),
              containers: z.array(
                z.object({
                  name: z.string(),
                  image: z.string().regex(/@sha256:[a-f0-9]{64}$/),
                  resources: z.object({
                    requests: z.object({ cpu: z.string(), memory: z.string() }),
                    limits: z.object({ cpu: z.string(), memory: z.string() }),
                  }),
                }),
              ),
            }),
          }),
        })
        .parse(object.spec)
      workloads.push({
        name: object.metadata.name,
        kind: object.kind,
        containers: workload.template.spec.containers.length,
      })
    }
    if (chart.name === 'sealed-secrets' && workloads.length !== 1)
      throw new Error('Exactly one sealer controller required.')
    if (
      chart.name === 'csi-driver-smb' &&
      (workloads.length !== 2 ||
        workloads.reduce((sum, workload) => sum + workload.containers, 0) !== 7 ||
        objects.some((object) => ['ClusterRole', 'ClusterRoleBinding'].includes(object.kind)))
    ) {
      throw new Error(
        'SMB requires only the reviewed Linux node/controller pair with separately scoped RBAC.',
      )
    }
    reports.push({
      chart: chart.name,
      version: chart.version,
      sha256: chart.chartSha256,
      workloads,
    })
  }
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
const rbac = z
  .array(
    z.object({
      kind: z.string(),
      rules: z.array(z.object({ resources: z.array(z.string()).optional() })).optional(),
    }),
  )
  .parse(Bun.YAML.parse(readFileSync(resolve(root, 'kubernetes/smb-rbac/rbac.yaml'), 'utf8')))
if (rbac.some((object) => object.rules?.some((rule) => rule.resources?.includes('secrets')))) {
  throw new Error('Static SMB CSI service accounts must not read Kubernetes Secrets.')
}
writeFileSync(
  resolve(dir, 'gitops-platform-chart-review.json'),
  `${JSON.stringify({ reviewedAt: new Date().toISOString(), reports, staticOnlyNoSecretRbac: true }, null, 2)}\n`,
  { mode: 0o600 },
)
console.log(
  JSON.stringify(
    { chartsQualified: reports, staticOnlyNoSecretRbac: true, liveDeploymentClaimed: false },
    null,
    2,
  ),
)
