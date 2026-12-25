import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import ports from '../../kubernetes/public-ingress/ports.json'

const root = resolve(__dirname, '../..')
const monitoring = JSON.parse(
  readFileSync(resolve(root, 'kubernetes/gitops/observability-values.json'), 'utf8'),
)
const routes = monitoring.alertmanager.config.route.routes

test('GitOps keeps alert overrides and ignores obsolete private chart settings', () => {
  const override = { defaultRules: { disabled: { ExampleAlert: true } } }
  for (const chart of [undefined, override]) {
    const result = spawnSync('helm', ['template', 'test', 'kubernetes/gitops', '-f', '-'], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify({
        repoURL: 'https://example.com/cloudlab',
        observability: { enabled: true, values: { chart } },
      }),
    })
    expect(result.status).toBe(0)
    const apps = Bun.YAML.parse(result.stdout) as {
      metadata: { name: string }
      spec: { source: { helm: { valuesObject: typeof monitoring } } }
    }[]
    const app = apps.find((item) => item?.metadata.name === 'cloudlab-observability')
    const values = app?.spec.source.helm.valuesObject
    expect(values).toMatchObject(monitoring)
    expect(values.defaultRules.disabled.ExampleAlert).toBeUndefined()
    expect(values.defaultRules.disabled.CPUThrottlingHigh).toBe(true)
    expect(values.defaultRules.disabled.KubeJobFailed).toBe(true)
    const group = values.additionalPrometheusRulesMap['cpu-throttling'].groups[0]
    expect(group.rules).toHaveLength(1)
    const rule = group.rules[0]
    expect(rule).toMatchObject({
      alert: 'CPUThrottlingHigh',
      for: '15m',
      labels: { severity: 'info' },
    })
    expect(rule.expr).toContain('unless on (cluster, namespace, pod, container)')
    expect(rule.expr).toContain('container=~"otel|discovery-agent"')
    expect(rule.expr).toContain('container="oke-node-problem-detector"')
    expect(rule.expr).toContain('kube_pod_container_resource_limits')
    expect(rule.expr).toContain('kube_pod_status_ready')
    expect(rule.expr).toContain('kube_pod_container_status_restarts_total')
  }
}, 30000)

test('Observability chart remains bounded and never requests storage or public ingress', () => {
  const values = {
    enabled: true,
    encryptedData: {
      'admin-user': 'sealed-user',
      'admin-password': 'sealed-password',
      'discord-webhook-url': 'sealed-webhook',
    },
    beszelEncryptedData: { 'beszel-email': 'sealed-email', 'beszel-password': 'sealed-password' },
  }
  const result = spawnSync(
    'helm',
    [
      'template',
      'cloudlab-observability',
      'kubernetes/observability',
      '--values',
      '-',
      '--namespace',
      'observability',
    ],
    { cwd: root, encoding: 'utf8', input: JSON.stringify(values), timeout: 30000 },
  )
  expect(result.status).toBe(0)
  const objects = (Bun.YAML.parse(result.stdout) as unknown[]).filter((value) => value !== null)
  expect(
    objects.some((value) => (value as { kind?: string }).kind === 'PersistentVolumeClaim'),
  ).toBe(false)
  expect(objects.some((value) => (value as { kind?: string }).kind === 'Ingress')).toBe(false)
  const hub = objects.find((value) => {
    const object = value as { kind?: string; metadata?: { name?: string } }
    return object.kind === 'Deployment' && object.metadata?.name === 'beszel'
  }) as {
    kind: string
    spec: {
      template: {
        spec: { volumes: { name: string; persistentVolumeClaim?: { claimName: string } }[] }
      }
    }
  }
  expect(hub.kind).toBe('Deployment')
  expect(hub.spec.template.spec.volumes).toContainEqual({
    name: 'data',
    persistentVolumeClaim: { claimName: 'media-config' },
  })
  expect(objects.some((value) => (value as { kind?: string }).kind === 'DaemonSet')).toBe(false)
  expect(objects.some((value) => (value as { kind?: string }).kind === 'LoadBalancer')).toBe(false)
  const bootstrap = readFileSync(resolve(root, 'kubernetes/bootstrap/cost-guards.yaml'), 'utf8')
  expect(bootstrap).toContain('name: observability')
  expect(bootstrap).toContain('pod-security.kubernetes.io/enforce: privileged')
  expect(result.stdout).toContain('subPath: production/beszel')
})

test('Beszel agent requires sealed registration and remains network-restricted', () => {
  const render = (beszelEncryptedData: Record<string, string>) =>
    spawnSync('helm', ['template', 'obs', 'kubernetes/observability', '--values', '-'], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify({
        enabled: true,
        beszelAgent: { enabled: true },
        encryptedData: { 'discord-webhook-url': 'sealed' },
        beszelEncryptedData,
      }),
    })
  const credentials = { 'beszel-email': 'sealed', 'beszel-password': 'sealed' }
  expect(render(credentials).status).not.toBe(0)
  expect(render({ ...credentials, 'beszel-key': 'sealed' }).status).not.toBe(0)
  const result = render({ ...credentials, 'beszel-key': 'sealed', 'beszel-token': 'sealed' })
  expect(result.status).toBe(0)
  const objects = Bun.YAML.parse(result.stdout) as {
    kind: string
    metadata: { name: string }
    spec: {
      template?: { spec: { hostNetwork?: boolean; containers: { volumeMounts?: unknown[] }[] } }
    }
  }[]
  const agent = objects.find(
    ({ kind, metadata }) => kind === 'DaemonSet' && metadata.name === 'beszel-agent',
  )
  expect(agent?.spec.template?.spec.hostNetwork).not.toBe(true)
  expect(agent?.spec.template?.spec.containers[0]?.volumeMounts?.length).toBe(1)
  expect(result.stdout).toContain('name: beszel-agent')
  expect(result.stdout).toContain('ports:')
  expect(result.stdout).not.toContain('hostPath:')
})

test('Legacy in-cluster Discord watchdog and transfer-ledger runtime are removed', () => {
  expect(existsSync(resolve(root, 'runtime/daemon.py'))).toBe(false)
  expect(existsSync(resolve(root, 'runtime/notify.py'))).toBe(false)
  expect(readFileSync(resolve(root, 'package.json'), 'utf8')).not.toContain('alerts:test')
  expect(existsSync(resolve(root, 'scripts/prepare-media-ownership.py'))).toBe(false)
})

test('Media and VPN availability use Kubernetes-native Alertmanager rules', () => {
  const observability = readFileSync(
    resolve(root, 'kubernetes/observability/templates/resources.yaml'),
    'utf8',
  )
  expect(observability).toContain('CloudlabMediaPodNotReady')
  expect(observability).toContain('CloudlabVpnUnavailable')
  expect(observability).not.toContain('cloudlab-safety')
  expect(observability).not.toContain('media-guard')
})

test('Operator-only observability hostnames route exact backends and ports', () => {
  const ingress = readFileSync(
    resolve(root, 'kubernetes/public-ingress/templates/ingress.yaml'),
    'utf8',
  )
  const values = readFileSync(resolve(root, 'kubernetes/public-ingress/values.yaml'), 'utf8')
  expect(values).toContain('publicHosts: [plex]')
  expect(values).toContain('adminHosts: []')
  expect(values).not.toContain('adminCidrs:')
  expect(ingress).toContain('{{- range .Values.publicHosts }}')
  expect(ingress).toContain('rule: Host(`{{ . }}.{{ $domain }}`)')
  expect(ingress).toContain('beszel" "port" 8090')
  expect(ingress).toContain('cloudlab-monitoring-prometheus" "port" 9090')
  expect(ingress).toContain('cloudlab-monitoring-alertmanager" "port" 9093')
  expect(ingress).toContain('uptime-kuma" "port" 3001')
  expect(ingress).toContain('middlewares: [secure-headers]')
  expect(ingress).not.toContain('admin-only:')
  expect(ingress).not.toContain('sourceRange:')
  expect(ingress).not.toContain('rule: Host(`scryer.')
  expect(ingress).not.toContain('rule: Host(`grafana.')
})

test('Public Traefik can reach only Plex on its backend port', () => {
  const result = spawnSync(
    'helm',
    [
      'template',
      'public-ingress',
      'kubernetes/public-ingress',
      '--set',
      'enabled=true,domain=example.com,image=traefik,nlb.subnetId=test,nlb.nsgId=test',
    ],
    { cwd: root, encoding: 'utf8', timeout: 30000 },
  )
  expect(result.status).toBe(0)
  const objects = Bun.YAML.parse(result.stdout) as {
    kind: string
    metadata: { name: string; namespace: string }
    spec: unknown
  }[]
  const service = objects.find(
    (object) => object?.kind === 'Service' && object.metadata.name === 'media-ingress',
  )
  expect(service?.spec).toMatchObject({
    healthCheckNodePort: ports.health,
    ports: [{ port: ports.https, targetPort: ports.target, nodePort: ports.node }],
  })
  const policy = readFileSync(resolve(root, 'kubernetes/bootstrap/cost-guards.yaml'), 'utf8')
  expect(policy).toContain(`object.spec.healthCheckNodePort == ${ports.health}`)
  expect(policy).toContain(`object.spec.ports[0].nodePort == ${ports.node}`)
  expect(policy).toContain(`object.spec.ports[0].port == ${ports.https}`)
  const backend = objects.find(
    (object) =>
      object?.kind === 'NetworkPolicy' && object.metadata.name === 'cloudlab-public-plex-backend',
  )
  expect(backend?.metadata.namespace).toBe('media')
  expect(backend?.spec).toEqual({
    order: 5,
    selector: "cloudlab-app == 'plex'",
    types: ['Ingress'],
    ingress: [
      {
        action: 'Allow',
        protocol: 'TCP',
        source: {
          namespaceSelector: "kubernetes.io/metadata.name == 'ingress'",
          selector: "cloudlab-role == 'ingress'",
        },
        destination: { ports: [32400] },
      },
    ],
  })
})

test('Administrative services use Tailnet Ingresses without Funnel', () => {
  const tailscale = readFileSync(
    resolve(root, 'kubernetes/tailscale/templates/resources.yaml'),
    'utf8',
  )
  for (const hostname of [
    'beszel',
    'prometheus',
    'alertmanager',
    'uptime',
    'scryer',
    'qbittorrent',
    'weaver',
    'homeassistant',
    'bitwarden',
    'n8n',
    'argocd',
  ]) {
    expect(tailscale).toContain(`  name: ${hostname}`)
  }
  expect(tailscale).not.toContain('tailscale.com/funnel:')
  expect(tailscale.match(/ingressClassName: tailscale/g)?.length).toBe(11)
  expect(tailscale).toContain('kind: SealedSecret')
  expect(tailscale).toContain('tailscale-operator-oauth')
  expect(tailscale).not.toContain('kind: Service')
  expect(tailscale).not.toContain('ExternalName')
  expect(tailscale).toContain('name: argocd')
  expect(tailscale).toContain('namespace: argocd')
})

test('Uptime Kuma uses emptyDir, restricted execution and HTTPS-only public egress', () => {
  const observability = readFileSync(
    resolve(root, 'kubernetes/observability/templates/resources.yaml'),
    'utf8',
  )
  expect(observability).toContain('name: uptime-kuma')
  expect(observability).not.toContain('kind: PersistentVolumeClaim')
  expect(observability).toContain('emptyDir: {sizeLimit: 1Gi}')
  expect(observability).toContain('readOnlyRootFilesystem: true')
  expect(observability).toContain('drop: [ALL]')
  expect(observability).toContain('type: RuntimeDefault')
  expect(observability).toContain('automountServiceAccountToken: false')
  expect(observability).toContain('notNets: [10.0.0.0/8')
  expect(observability).toContain('ports: [443]')
  expect(observability).toContain('requests: {cpu: 100m, memory: 256Mi}')
  expect(observability).toContain('limits: {cpu: 500m, memory: 512Mi}')
  expect(observability).toContain(
    "namespaceSelector: kubernetes.io/metadata.name == 'observability'",
  )
  expect(observability).toContain('ports: [80, 3001, 9090, 9093]')
  expect(observability).toContain('ports: [53]')
})

test('Uptime Kuma monitor definitions use internal cluster endpoints for admin services', () => {
  const observability = readFileSync(
    resolve(root, 'kubernetes/observability/templates/resources.yaml'),
    'utf8',
  )
  expect(observability).toContain('https://argocd-server.argocd.svc.cluster.local:443/healthz')
  expect(observability).toContain('http://beszel.media.svc.cluster.local:8090/')
  expect(observability).toContain(
    'http://cloudlab-monitoring-prometheus.observability.svc.cluster.local:9090/-/ready',
  )
  expect(observability).toContain(
    'http://cloudlab-monitoring-alertmanager.observability.svc.cluster.local:9093/-/ready',
  )
  expect(observability).toContain(
    'http://uptime-kuma.observability.svc.cluster.local:3001/dashboard',
  )
  expect(observability).not.toContain('tailnet.example.invalid')
  expect(observability).toContain('http://plex.media.svc.cluster.local:32400/identity')
})

test('Beszel ingress policy is limited to Tailnet and local monitors', () => {
  const ingress = readFileSync(
    resolve(root, 'kubernetes/public-ingress/templates/ingress.yaml'),
    'utf8',
  )
  expect(ingress).toContain('name: cloudlab-ingress-beszel')
  expect(ingress).toContain("selector: app == 'beszel'")
  expect(ingress).toContain('destination: {ports: [8090]}')
  expect(ingress).toContain('namespace: media')
  expect(ingress).not.toContain('cloudlab-ingress-grafana')
})

test('Uptime Kuma can reach Argo CD and media HTTP targets', () => {
  const observability = readFileSync(
    resolve(root, 'kubernetes/observability/templates/resources.yaml'),
    'utf8',
  )
  const ingress = readFileSync(
    resolve(root, 'kubernetes/public-ingress/templates/ingress.yaml'),
    'utf8',
  )
  const argocd = readFileSync(resolve(root, 'kubernetes/argocd/bootstrap.yaml'), 'utf8')
  const media = readFileSync(resolve(root, 'kubernetes/media/network-policy.yaml'), 'utf8')

  expect(observability).toContain("namespaceSelector: kubernetes.io/metadata.name == 'argocd'")
  expect(observability).toContain('ports: [443, 8080]')
  expect(observability).toContain("namespaceSelector: kubernetes.io/metadata.name == 'media'")
  expect(observability).toContain('ports: [5678, 8123, 8080, 9090, 8090]')

  expect(ingress).toContain('destination: {ports: [32400, 8080, 9090]}')
  expect(argocd).toContain('kubernetes.io/metadata.name: observability')
  expect(argocd).toContain('- podSelector: {}')
  expect(media).toContain('kubernetes.io/metadata.name: observability')
  expect(media).toContain('port: 8080')
  expect(media).toContain('port: 9090')
  expect(media).toContain('tailscale.com/parent-resource: beszel')
  expect(media).toContain('port: 8090')
})

test('Kubernetes API proxy traffic can reach Prometheus', () => {
  const ingress = readFileSync(
    resolve(root, 'kubernetes/public-ingress/templates/ingress.yaml'),
    'utf8',
  )
  for (const [name, port] of [['cloudlab-ingress-prometheus', '9090']]) {
    const policy = ingress.match(new RegExp(`name: ${name}[\\s\\S]*?(?=^---$|\\Z)`, 'm'))?.[0]
    expect(policy).toBeDefined()
    expect(policy).toContain('source:')
    expect(policy).toContain('nets: {{ .Values.proxyCidrs | toJson }}')
    expect(policy).toContain(`destination: {ports: [${port}]}`)
  }
})

test('Prometheus can scrape Alertmanager', () => {
  const ingress = readFileSync(
    resolve(root, 'kubernetes/public-ingress/templates/ingress.yaml'),
    'utf8',
  )
  for (const [name, port] of [['cloudlab-ingress-alertmanager', '9093']]) {
    const policy = ingress.match(new RegExp(`name: ${name}[\\s\\S]*?(?=^---$|\\Z)`, 'm'))?.[0]
    expect(policy).toBeDefined()
    expect(policy).toContain("namespaceSelector: kubernetes.io/metadata.name == 'observability'")
    expect(policy).toContain('selector: "app.kubernetes.io/name == \'prometheus\'"')
    expect(policy).toContain(`destination: {ports: [${port}]}`)
  }
  const alertmanagerPolicy = ingress.match(
    /name: cloudlab-ingress-alertmanager[\s\S]*?(?=^---$|Z)/m,
  )?.[0]
  expect(alertmanagerPolicy).toBeDefined()
  expect(alertmanagerPolicy).toContain('destination: {ports: [9093, 8080]}')
})

test('Beszel replaces Grafana without affecting Prometheus rules', () => {
  const observability = readFileSync(
    resolve(root, 'kubernetes/observability/templates/resources.yaml'),
    'utf8',
  )
  expect(observability).not.toContain('cloudlab-grafana-dashboard')
  expect(observability).toContain('CloudlabVpnUnavailable')
  expect(monitoring.grafana.enabled).toBe(false)
})

test('Prometheus node exporter has headroom under CPU pressure', () => {
  expect(monitoring['prometheus-node-exporter'].resources).toEqual({
    requests: { cpu: '20m', memory: '32Mi' },
    limits: { cpu: '200m', memory: '64Mi' },
  })
})

test('Application config backup does not call the retired runtime notifier', () => {
  const backup = readFileSync(resolve(root, 'kubernetes/backup/templates/backup.yaml'), 'utf8')
  expect(backup).toContain('set -eu')
  expect(backup).toContain('ttlSecondsAfterFinished: 86400')
  expect(backup).not.toContain('notify ')
  expect(backup).toContain('backup and repository check passed')
  expect(backup).toContain('secretKeyRef: {name: cloudlab-backup')
})

test('Beszel uses the retained config claim and the existing backup captures its SQLite state', () => {
  const backup = readFileSync(resolve(root, 'kubernetes/backup/templates/backup.yaml'), 'utf8')
  const beszel = readFileSync(
    resolve(root, 'kubernetes/observability/templates/beszel.yaml'),
    'utf8',
  )
  expect(beszel).toContain('namespace: media')
  expect(beszel).toContain('subPath: production/beszel')
  expect(beszel).toContain('claimName: media-config')
  expect(backup).toContain('source, target = Path("/config"), Path("/stage")')
  expect(backup).toContain('target / "beszel/data.db"')
  expect(backup).toContain('restic backup /config /stage --host cloudlab --tag configs')
  expect(backup).toContain('subPath: production, readOnly: true')
})

test('Backup heartbeat runs after restic and requires its own sealed credential', () => {
  const render = (healthchecksEnabled: boolean, sealedPingId: boolean) =>
    spawnSync(
      'helm',
      ['template', 'application-config-backup', 'kubernetes/backup', '--values', '-'],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 30000,
        input: JSON.stringify({
          enabled: true,
          resticImage: 'restic',
          pythonImage: 'python',
          healthchecks: { enabled: healthchecksEnabled },
          encryptedData: {
            RESTIC_PASSWORD: 'sealed-password',
            ...(sealedPingId ? { HC_PING_ID: 'sealed-ping-id' } : {}),
          },
        }),
      },
    )
  const missing = render(true, false)
  expect(missing.status).not.toBe(0)
  expect(missing.stderr).toContain('requires sealed HC_PING_ID')
  for (const enabled of [false, true]) {
    const result = render(enabled, enabled)
    if (result.status !== 0) throw new Error(result.stderr)
    const objects = Bun.YAML.parse(result.stdout) as (
      | {
          kind: 'CronJob'
          metadata: { name: string }
          spec: {
            jobTemplate: {
              spec: {
                template: {
                  spec: {
                    initContainers: { name: string; env?: { name: string }[] }[]
                    containers: { name: string; env?: { name: string }[] }[]
                  }
                }
              }
            }
          }
        }
      | { kind: 'ConfigMap'; data: Record<string, string> }
      | { kind: 'SealedSecret' | 'NetworkPolicy' }
      | null
    )[]
    const backupScript = objects.find((object) => object?.kind === 'ConfigMap')?.data['backup.sh']
    expect(backupScript).toContain('restic unlock || fail "stale lock cleanup"\nrestic backup ')
    expect(backupScript).not.toContain('--remove-all')
    const job = objects.find(
      (object) =>
        object?.kind === 'CronJob' && object.metadata.name === 'application-config-backup',
    )
    if (job?.kind !== 'CronJob') throw new Error('Backup CronJob is missing')
    const pod = job.spec.jobTemplate.spec.template.spec
    expect(pod.initContainers.map(({ name }) => name)).toEqual(
      enabled ? ['snapshot', 'restic'] : ['snapshot'],
    )
    expect(pod.containers.map(({ name }) => name)).toEqual(enabled ? ['healthchecks'] : ['restic'])
    if (enabled) {
      expect(
        pod.containers.find(({ name }) => name === 'restic')?.env?.map(({ name }) => name),
      ).toBeUndefined()
      expect(pod.containers[0]?.env?.map(({ name }) => name)).toEqual(['HC_PING_ID'])
    }
  }
})

test('Job alerts use terminal failure and match a later successful run by CronJob owner', () => {
  const result = spawnSync('helm', ['template', 'test', 'kubernetes/observability', '-f', '-'], {
    cwd: root,
    encoding: 'utf8',
    input: JSON.stringify({
      enabled: true,
      encryptedData: { 'discord-webhook-url': 'sealed' },
      beszelEncryptedData: { 'beszel-email': 'sealed', 'beszel-password': 'sealed' },
    }),
  })
  if (result.status !== 0) throw new Error(result.stderr)
  const docs = Bun.YAML.parse(result.stdout) as ({
    kind: string
    spec: { groups: { rules: { alert?: string; record?: string; expr: string }[] }[] }
  } | null)[]
  const rules = docs
    .filter((doc) => doc?.kind === 'PrometheusRule')
    .flatMap((doc) => doc?.spec.groups.flatMap((group) => group.rules) ?? [])
  const start = rules.find((rule) => rule.record === 'cloudlab:cronjob_job_start_time_seconds')
  expect(start?.expr).toContain('kube_job_owner{owner_kind="CronJob",owner_is_controller="true"}')
  const job = rules.find((rule) => rule.alert === 'CloudlabJobFailed')
  expect(job?.expr).toContain('kube_job_failed{condition="true"}')
  expect(job?.expr).toContain('unless on (namespace, job_name)')
  expect(job?.expr).toContain('< on (namespace, owner_name) group_left')
  expect(job?.expr).toContain('kube_job_complete{condition="true"}')
  expect(rules.find((rule) => rule.alert === 'CloudlabPodNotReady')?.expr).toContain(
    'phase=~"Pending|Running|Unknown"',
  )
  expect(rules.some((rule) => rule.alert === 'CloudlabRecoveryOverdue')).toBe(true)
})

test('OCI provider CPU throttling alerts are not sent to Discord', () => {
  expect(routes).toContainEqual({
    receiver: 'null',
    matchers: [
      'alertname="CPUThrottlingHigh"',
      'namespace="kube-system"',
      'pod=~"oke-dataplane-observability-agent-.+|oke-node-problem-detector-.+"',
    ],
  })
})

test('Info and none severity alerts are not sent to Discord', () => {
  for (const severity of ['info', 'none']) {
    expect(routes).toContainEqual({ receiver: 'null', matchers: [`severity="${severity}"`] })
  }
})

test('Recovery checks run weekly without a live mount, an API token or backup writes', () => {
  const values = {
    enabled: true,
    resticImage: 'restic',
    pythonImage: 'python',
    encryptedData: { RESTIC_PASSWORD: 'sealed' },
  }
  const render = (recovery: boolean) => {
    const result = spawnSync('helm', ['template', 'test', 'kubernetes/backup', '--values', '-'], {
      cwd: root,
      encoding: 'utf8',
      input: JSON.stringify(recovery ? values : { ...values, recovery: { enabled: false } }),
    })
    if (result.status !== 0) throw new Error(result.stderr)
    return Bun.YAML.parse(result.stdout) as {
      kind: string
      metadata: { name: string }
      spec: { jobTemplate: { spec: { template: { spec: Record<string, unknown> } } } }
      data: Record<string, string>
    }[]
  }
  const docs = render(true)
  const job = docs.find(
    (doc) => doc?.kind === 'CronJob' && doc.metadata.name === 'application-config-recovery',
  )
  expect(job?.spec).toMatchObject({
    schedule: '0 8 * * 0',
    timeZone: 'Europe/Bucharest',
    concurrencyPolicy: 'Forbid',
  })
  const pod = job?.spec.jobTemplate.spec.template.spec
  expect(pod).toMatchObject({
    automountServiceAccountToken: false,
    restartPolicy: 'Never',
    initContainers: [{ name: 'install-restic', image: 'restic' }],
    containers: [
      { name: 'verify', image: 'python', command: ['python', '-B', '/scripts/backup_check.py'] },
    ],
    volumes: [
      { name: 'tools', emptyDir: { sizeLimit: '128Mi' } },
      { name: 'scratch', emptyDir: { sizeLimit: '5Gi' } },
      { name: 'scripts' },
    ],
  })
  expect(JSON.stringify(pod)).not.toMatch(
    /persistentVolumeClaim|hostPath|backup\.sh|snapshot\.py|HC_PING_ID/,
  )
  const code = docs.find((doc) => doc?.kind === 'ConfigMap')?.data['backup_check.py']
  expect(code?.trim()).toBe(
    readFileSync(resolve(root, 'kubernetes/backup/backup_check.py'), 'utf8').trim(),
  )
  expect(
    render(false)
      .filter((doc) => doc?.kind === 'CronJob')
      .map((doc) => doc.metadata.name),
  ).toEqual(['application-config-backup'])
})
