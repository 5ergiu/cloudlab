import { isIP } from 'node:net'
import { z } from 'zod'

const key = z.string().refine((value) => {
  const bytes = Buffer.from(value, 'base64')
  return bytes.length === 32 && bytes.toString('base64') === value
})
const publicIpv4 = z.ipv4().refine((value) => {
  const [a = 0, b = 0] = value.split('.').map(Number)
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 0 || b === 168)) ||
    (a === 198 && (b === 18 || b === 19 || b === 51)) ||
    (a === 203 && b === 0)
  )
})
export const airvpnProfileSchema = z.object({
  privateKey: key,
  publicKey: key,
  presharedKey: key,
  address: z.string().refine((value) => value.endsWith('/32') && isIP(value.slice(0, -3)) === 4),
  dns: z.ipv4(),
  endpointAddress: publicIpv4,
  endpointPort: z.number().int().min(1).max(65535),
  mtu: z.number().int().min(1280).max(1500),
  keepalive: z.number().int().min(0).max(120),
})
export type AirvpnProfile = z.infer<typeof airvpnProfileSchema>

export function parseAirvpnProfile(text: string): AirvpnProfile {
  const allowed: Record<string, readonly string[]> = {
    Interface: ['PrivateKey', 'Address', 'DNS', 'MTU'],
    Peer: ['PublicKey', 'PresharedKey', 'Endpoint', 'AllowedIPs', 'PersistentKeepalive'],
  }
  const fields: Record<string, string> = {}
  const sections = new Set<string>()
  let section = ''
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const header = /^\[([A-Za-z]+)\]$/.exec(line)
    if (header?.[1]) {
      section = header[1]
      if (!allowed[section] || sections.has(section))
        throw new Error('Unsupported AirVPN profile section.')
      sections.add(section)
      continue
    }
    const pair = /^(\w+)\s*=\s*(.+)$/.exec(line)
    const name = pair?.[1]
    const value = pair?.[2]
    if (!name || !value || !allowed[section]?.includes(name) || `${section}.${name}` in fields)
      throw new Error('Unsupported or duplicate AirVPN profile field.')
    fields[`${section}.${name}`] = value.trim()
  }
  if (fields['Peer.AllowedIPs'] !== '0.0.0.0/0')
    throw new Error('A full-tunnel IPv4-only AirVPN profile is required.')
  const endpoint = /^([0-9.]+):([0-9]+)$/.exec(fields['Peer.Endpoint'] ?? '')
  return airvpnProfileSchema.parse({
    privateKey: fields['Interface.PrivateKey'],
    publicKey: fields['Peer.PublicKey'],
    presharedKey: fields['Peer.PresharedKey'],
    address: fields['Interface.Address'],
    dns: fields['Interface.DNS'],
    endpointAddress: endpoint?.[1],
    endpointPort: Number(endpoint?.[2]),
    mtu: Number(fields['Interface.MTU']),
    keepalive: Number(fields['Peer.PersistentKeepalive']),
  })
}

export function singBoxConfig(
  profile: AirvpnProfile,
  password: string,
  socksUsername: 'qbittorrent' = 'qbittorrent',
) {
  airvpnProfileSchema.parse(profile)
  if (password.length < 32) throw new Error('A dedicated strong proxy credential is required.')
  return {
    log: { level: 'warn' },
    dns: {
      servers: [{ type: 'udp', tag: 'vpn-dns', server: profile.dns, detour: 'airvpn' }],
      final: 'vpn-dns',
      strategy: 'ipv4_only',
    },
    inbounds: [
      {
        type: 'socks',
        tag: socksUsername,
        listen: '0.0.0.0',
        listen_port: 1080,
        users: [{ username: socksUsername, password }],
      },
    ],
    endpoints: [
      {
        type: 'wireguard',
        tag: 'airvpn',
        system: false,
        mtu: profile.mtu,
        workers: 1,
        address: [profile.address],
        private_key: profile.privateKey,
        peers: [
          {
            address: profile.endpointAddress,
            port: profile.endpointPort,
            public_key: profile.publicKey,
            pre_shared_key: profile.presharedKey,
            allowed_ips: ['0.0.0.0/0'],
            persistent_keepalive_interval: profile.keepalive,
          },
        ],
      },
    ],
    route: { final: 'airvpn', default_domain_resolver: 'vpn-dns' },
  }
}

export const VPN_GATEWAY = 'cloudlab-vpn'
export const VPN_RUNTIME_SECRET = 'cloudlab-qbittorrent-vpn'
const gatewaySelector = "cloudlab-vpn == 'gateway'"

export function vpnGatewayResources(
  image: string,
  profile: AirvpnProfile,
  app: 'qbittorrent' = 'qbittorrent',
) {
  if (!/^ghcr\.io\/sagernet\/sing-box:v[0-9.]+@sha256:[a-f0-9]{64}$/.test(image))
    throw new Error('Pinned ARM64 image required.')
  airvpnProfileSchema.parse(profile)
  const metadata = { name: VPN_GATEWAY, namespace: 'media' }
  const labels = { 'cloudlab-vpn': 'gateway' }
  const gatewaySelector = "cloudlab-vpn == 'gateway'"
  const clients = `cloudlab-media == 'production' && cloudlab-app == '${app}'`
  return [
    {
      apiVersion: 'crd.projectcalico.org/v1',
      kind: 'NetworkPolicy',
      metadata,
      spec: {
        order: 5,
        selector: gatewaySelector,
        types: ['Ingress', 'Egress'],
        ingress: [
          {
            action: 'Allow',
            protocol: 'TCP',
            source: { selector: clients },
            destination: { ports: [1080] },
          },
          {
            action: 'Allow',
            protocol: 'UDP',
            source: { selector: clients },
            destination: { ports: ['1080:65535'] },
          },
          { action: 'Deny' },
        ],
        egress: [
          {
            action: 'Allow',
            protocol: 'UDP',
            destination: { nets: [`${profile.endpointAddress}/32`], ports: [profile.endpointPort] },
          },
          { action: 'Deny' },
        ],
      },
    },
    {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { ...metadata, labels },
      spec: {
        restartPolicy: 'Always',
        automountServiceAccountToken: false,
        dnsPolicy: 'None',
        dnsConfig: { nameservers: ['127.0.0.1'] },
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          fsGroup: 1000,
          seccompProfile: { type: 'RuntimeDefault' },
        },
        containers: [
          {
            name: 'vpn',
            image,
            command: ['/usr/local/bin/sing-box', 'run', '-c', '/config/config.json'],
            securityContext: {
              allowPrivilegeEscalation: false,
              readOnlyRootFilesystem: true,
              capabilities: { drop: ['ALL'] },
            },
            resources: {
              requests: { cpu: '50m', memory: '64Mi' },
              limits: { cpu: '500m', memory: '512Mi' },
            },
            volumeMounts: [{ name: 'config', mountPath: '/config', readOnly: true }],
            readinessProbe: {
              tcpSocket: { port: 1080 },
              initialDelaySeconds: 5,
              periodSeconds: 5,
              timeoutSeconds: 2,
              failureThreshold: 3,
            },
            livenessProbe: {
              tcpSocket: { port: 1080 },
              initialDelaySeconds: 15,
              periodSeconds: 10,
              timeoutSeconds: 2,
              failureThreshold: 3,
            },
          },
        ],
        volumes: [
          {
            name: 'config',
            secret: {
              secretName: VPN_RUNTIME_SECRET,
              defaultMode: 0o440,
            },
          },
        ],
      },
    },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata,
      spec: {
        type: 'ClusterIP',
        selector: labels,
        ports: [
          { name: 'socks', protocol: 'TCP', port: 1080, targetPort: 1080 },
          { name: 'socks-udp', protocol: 'UDP', port: 1080, targetPort: 1080 },
        ],
      },
    },
  ]
}

export function downloadClientPolicy(
  app: 'qbittorrent' | 'weaver',
  apiIps: string[],
  profile: AirvpnProfile,
) {
  if (!apiIps.length || apiIps.some((ip) => isIP(ip) !== 4))
    throw new Error('Explicit Kubernetes API addresses are required.')
  airvpnProfileSchema.parse(profile)
  const transfer =
    app === 'qbittorrent'
      ? [
          {
            action: 'Allow',
            protocol: 'TCP',
            destination: { selector: gatewaySelector, ports: [1080] },
          },
          {
            action: 'Allow',
            protocol: 'UDP',
            destination: { selector: gatewaySelector, ports: ['1080:65535'] },
          },
        ]
      : [
          {
            action: 'Allow',
            protocol: 'UDP',
            destination: {
              nets: [`${profile.endpointAddress}/32`],
              ports: [profile.endpointPort],
            },
          },
        ]
  return {
    apiVersion: 'crd.projectcalico.org/v1',
    kind: 'NetworkPolicy',
    metadata: { name: `cloudlab-${app}-vpn-only`, namespace: 'media' },
    spec: {
      order: 5,
      selector: `cloudlab-app == '${app}'`,
      types: ['Egress'],
      egress: [
        {
          action: 'Allow',
          protocol: 'TCP',
          destination: { nets: apiIps.map((ip) => `${ip}/32`), ports: [443, 6443] },
        },
        ...transfer,
        { action: 'Deny' },
      ],
    },
  }
}
