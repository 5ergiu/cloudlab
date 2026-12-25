import { expect, test } from 'bun:test'
import {
  downloadClientPolicy,
  parseAirvpnProfile,
  singBoxConfig,
  vpnGatewayResources,
} from './download-vpn.js'

const k = Buffer.alloc(32, 1).toString('base64')
const text = `[Interface]
Address = 10.1.2.3/32
PrivateKey = ${k}
MTU = 1320
DNS = 10.128.0.1
[Peer]
PublicKey = ${k}
PresharedKey = ${k}
Endpoint = 1.1.1.1:1637
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 15
`
test('AirVPN parsing refuses command hooks, duplicate peers, split tunnels and unsafe destinations', () => {
  for (const changed of [
    `${text}PostUp = arbitrary command\n`,
    `${text}[Peer]\n`,
    text.replace('0.0.0.0/0', '10.0.0.0/8'),
    text.replace('1.1.1.1:1637', '169.254.169.254:1637'),
  ])
    expect(() => parseAirvpnProfile(changed)).toThrow()
})
test('SOCKS and its DNS have only a userspace WireGuard path with no direct fallback', () => {
  const config = singBoxConfig(parseAirvpnProfile(text), 'x'.repeat(40))
  expect(config.route.final).toBe('airvpn')
  expect(config.dns.servers[0]?.detour).toBe('airvpn')
  expect(config.endpoints[0]?.system).toBe(false)
  expect(config.endpoints[0]?.peers[0]?.allowed_ips).toEqual(['0.0.0.0/0'])
  expect('outbounds' in config).toBe(false)
})
test('Gateway adds no host privileges, token, storage or public Service; only qBittorrent can enter', () => {
  const resources = vpnGatewayResources(
    `ghcr.io/sagernet/sing-box:v1.14.4@sha256:${'a'.repeat(64)}`,
    parseAirvpnProfile(text),
  )
  const pod = resources.find((r) => r.kind === 'Pod')
  const service = resources.find((r) => r.kind === 'Service')
  const policy = resources.find((r) => r.kind === 'NetworkPolicy')
  expect(pod?.spec).toMatchObject({
    restartPolicy: 'Always',
    automountServiceAccountToken: false,
    securityContext: { runAsNonRoot: true },
  })
  expect(pod?.spec.containers?.[0]?.resources.limits.memory).toBe('512Mi')
  expect(pod?.spec.containers?.[0]?.readinessProbe.tcpSocket.port).toBe(1080)
  expect(pod?.spec.containers?.[0]?.livenessProbe.tcpSocket.port).toBe(1080)
  expect(pod?.spec.containers?.[0]?.securityContext.capabilities.drop).toEqual(['ALL'])
  expect(service?.spec.type).toBe('ClusterIP')
  expect(pod?.metadata.name).toBe(service?.metadata.name)
  expect(policy?.metadata.name).toBe(service?.metadata.name)
  expect(service?.spec.selector).toEqual({ 'cloudlab-vpn': 'gateway' })
  expect(
    downloadClientPolicy('qbittorrent', ['10.96.0.1'], parseAirvpnProfile(text)).spec.egress[1],
  ).toMatchObject({
    destination: { selector: policy?.spec.selector },
  })
  expect(policy?.spec.ingress?.[0]?.source?.selector).toBe(
    "cloudlab-media == 'production' && cloudlab-app == 'qbittorrent'",
  )
  expect(policy?.spec.egress?.at(-1)).toEqual({ action: 'Deny' })
})

test('Client kill switches leave quarantine first and deny direct DNS, public TCP and all fallback paths', () => {
  for (const app of ['qbittorrent', 'weaver'] as const) {
    const policy = downloadClientPolicy(app, ['10.96.0.1'], parseAirvpnProfile(text))
    expect(policy.spec.order).toBeGreaterThan(0)
    expect(policy.spec.order).toBeLessThan(10)
    expect(policy.spec.selector).toContain(`cloudlab-app == '${app}'`)
    expect(policy.spec.egress.at(-1)).toEqual({ action: 'Deny' })
    expect(policy.spec.egress[0]).toMatchObject({
      protocol: 'TCP',
      destination: { nets: ['10.96.0.1/32'], ports: [443, 6443] },
    })
    expect(JSON.stringify(policy)).not.toContain('0.0.0.0/0')
  }
})
