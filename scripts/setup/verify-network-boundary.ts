import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { BlockList } from 'node:net'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { network as exampleNetwork } from '../../infra/contract.json'

export function verifyNetworkBoundary(
  kubeconfig: string,
  env: NodeJS.ProcessEnv,
  podSubnet = exampleNetwork.podSubnet,
) {
  const [address, prefix] = podSubnet.split('/')
  if (!address || !prefix) throw new Error('Expected the pod subnet in CIDR form.')
  const network = new BlockList()
  network.addSubnet(address, Number(prefix))
  const response = spawnSync(
    'curl',
    [
      '--fail',
      '--silent',
      '--show-error',
      '--max-time',
      '30',
      'https://hub.docker.com/v2/repositories/library/busybox/tags/latest',
    ],
    { encoding: 'utf8', timeout: 35000 },
  )
  if (response.status !== 0) throw new Error('Latest diagnostic image lookup failed.')
  const metadata = z
    .object({
      images: z.array(z.object({ architecture: z.string(), os: z.string(), digest: z.string() })),
    })
    .parse(JSON.parse(response.stdout))
  const digest = metadata.images.find(
    (image) => image.architecture === 'arm64' && image.os === 'linux',
  )?.digest
  if (!digest || !/^sha256:[a-f0-9]{64}$/.test(digest))
    throw new Error('No verified latest ARM64 diagnostic image.')
  const image = `docker.io/library/busybox@${digest}`
  const suffix = Date.now().toString(36)
  const created: Array<{ name: string; namespace: string }> = []
  const privateDir = resolve(homedir(), '.config/cloudlab')
  function kubectl(name: string, args: string[], input?: string, timeout = 90000) {
    const result = spawnSync('kubectl', ['--kubeconfig', kubeconfig, ...args], {
      env,
      encoding: 'utf8',
      input,
      timeout,
    })
    writeFileSync(resolve(privateDir, `network-${name}.stderr`), result.stderr, { mode: 0o600 })
    if (result.status !== 0)
      throw new Error(`Network check ${name} failed; private diagnostics saved.`)
    return result.stdout
  }
  function pod(name: string, namespace: string, command: string[]) {
    const manifest = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name, namespace },
      spec: {
        restartPolicy: 'Never',
        automountServiceAccountToken: false,
        nodeSelector: { 'kubernetes.io/arch': 'arm64' },
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 65534,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers: [
          {
            name: 'probe',
            image,
            command,
            securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
            resources: {
              requests: { cpu: '10m', memory: '16Mi' },
              limits: { cpu: '100m', memory: '64Mi' },
            },
          },
        ],
      },
    }
    kubectl(`${name}-create`, ['create', '-f', '-'], JSON.stringify(manifest))
    created.push({ name, namespace })
  }
  function client(label: string, namespace: string, script: string) {
    const name = `cloudlab-${label}-${suffix}`
    pod(name, namespace, ['sh', '-ec', script])
    try {
      kubectl(
        `${label}-wait`,
        [
          'wait',
          '--for=jsonpath={.status.phase}=Succeeded',
          `pod/${name}`,
          '-n',
          namespace,
          '--timeout=45s',
        ],
        undefined,
        60000,
      )
    } catch (error) {
      const logs = kubectl(`${label}-failed-logs`, ['logs', name, '-n', namespace])
      writeFileSync(resolve(privateDir, `network-${label}.log`), logs, { mode: 0o600 })
      throw error
    }
    writeFileSync(
      resolve(privateDir, `network-${label}.log`),
      kubectl(`${label}-logs`, ['logs', name, '-n', namespace]),
      { mode: 0o600 },
    )
  }
  try {
    const server = `cloudlab-policy-server-${suffix}`
    pod(server, 'media', [
      'sh',
      '-ec',
      'printf "cloudlab-policy-canary\\n" > /tmp/index.html; exec httpd -f -p 8080 -h /tmp',
    ])
    kubectl('server-ready', [
      'wait',
      '--for=condition=Ready',
      `pod/${server}`,
      '-n',
      'media',
      '--timeout=60s',
    ])
    const info = JSON.parse(
      kubectl('server-get', ['get', 'pod', server, '-n', 'media', '-o', 'json']),
    )
    const ip = z.ipv4().parse(info.status.podIP)
    if (!network.check(ip)) throw new Error('Unexpected canary subnet.')
    client(
      'same-namespace',
      'media',
      `wget -q -T 5 -O - http://${ip}:8080/ | grep -q cloudlab-policy-canary; nslookup www.oracle.com >/dev/null`,
    )
    client(
      'cross-namespace',
      'default',
      `if wget -q -T 5 -O /dev/null http://${ip}:8080/; then exit 1; fi; echo CROSS_NAMESPACE_BLOCKED`,
    )
    client(
      'metadata',
      'media',
      "if wget -S -T 5 -O /dev/null http://169.254.169.254/ 2>/tmp/metadata.log; then exit 1; fi; grep -Eq 'timed out|Connection refused|Network unreachable|No route to host' /tmp/metadata.log; echo METADATA_BLOCKED",
    )
    console.log('Verified same-namespace access, cross-namespace denial, DNS and metadata denial.')
  } finally {
    for (const pod of created) {
      kubectl(`${pod.name}-cleanup`, [
        'delete',
        'pod',
        pod.name,
        '-n',
        pod.namespace,
        '--wait=false',
      ])
    }
  }
}
