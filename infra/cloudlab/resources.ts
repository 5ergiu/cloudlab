import * as hcloud from '@pulumi/hcloud'
import * as oci from '@pulumi/oci'
import * as pulumi from '@pulumi/pulumi'
import * as random from '@pulumi/random'
import { z } from 'zod'
import ports from '../../kubernetes/public-ingress/ports.json'
import { storage as capacity, network as exampleNetwork, oke, worker } from '../contract.json'
import { checkBoxPrice } from '../shared/hetzner-price.js'
import { kubernetesVersion, upgradeStage, workerRelease } from '../shared/safety.js'
import { deploymentLabelPrefix, type EnabledStorage, type Settings } from '../shared/settings.js'

export function createOciFoundation(
  settings: Settings,
  compartmentId: pulumi.Input<string>,
  provider: oci.Provider,
) {
  const release = workerRelease(upgradeStage(process.env.CLOUDLAB_UPGRADE_STAGE))
  const network = settings.deployment?.network ?? exampleNetwork
  const options = { provider, protect: true }
  const vcn = new oci.core.Vcn(
    'cloudlab',
    {
      compartmentId,
      cidrBlocks: [network.vcn],
      dnsLabel: 'cloudlab',
      displayName: 'cloudlab',
    },
    options,
  )
  const internet = new oci.core.InternetGateway(
    'cloudlab',
    {
      compartmentId,
      vcnId: vcn.id,
      enabled: true,
    },
    options,
  )
  const nat = new oci.core.NatGateway(
    'cloudlab',
    {
      compartmentId,
      vcnId: vcn.id,
      blockTraffic: false,
    },
    options,
  )
  const allServices = oci.core.getServicesOutput({}, { provider }).services.apply((services) => {
    const selected = services.find(
      (service) => service.name === 'All FRA Services In Oracle Services Network',
    )
    if (!selected) throw new Error('The expected Frankfurt Oracle service network is unavailable.')
    return selected
  })
  const serviceGateway = new oci.core.ServiceGateway(
    'cloudlab',
    {
      compartmentId,
      vcnId: vcn.id,
      services: [{ serviceId: allServices.id }],
    },
    options,
  )
  const publicRoutes = new oci.core.RouteTable(
    'cloudlab-public',
    {
      compartmentId,
      vcnId: vcn.id,
      routeRules: [
        { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: internet.id },
      ],
    },
    options,
  )
  const privateRoutes = new oci.core.RouteTable(
    'cloudlab-private',
    {
      compartmentId,
      vcnId: vcn.id,
      routeRules: [
        { destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: nat.id },
        {
          destination: allServices.cidrBlock,
          destinationType: 'SERVICE_CIDR_BLOCK',
          networkEntityId: serviceGateway.id,
        },
      ],
    },
    options,
  )
  const securityList = new oci.core.SecurityList(
    'cloudlab-nsg-only',
    {
      compartmentId,
      vcnId: vcn.id,
      ingressSecurityRules: [],
      egressSecurityRules: [],
    },
    options,
  )
  const subnet = (
    name: string,
    cidrBlock: string,
    publicIp: boolean,
    routeTableId: pulumi.Input<string>,
  ) =>
    new oci.core.Subnet(
      name,
      {
        compartmentId,
        vcnId: vcn.id,
        cidrBlock,
        dnsLabel: name.replace('cloudlab-', ''),
        prohibitPublicIpOnVnic: !publicIp,
        routeTableId,
        securityListIds: [securityList.id],
      },
      options,
    )
  const publicSubnet = subnet('cloudlab-public', network.publicSubnet, true, publicRoutes.id)
  const workerSubnet = subnet('cloudlab-workers', network.workerSubnet, false, privateRoutes.id)
  const podSubnet = subnet('cloudlab-pods', network.podSubnet, false, privateRoutes.id)
  const nsg = (name: string) =>
    new oci.core.NetworkSecurityGroup(
      name,
      {
        compartmentId,
        vcnId: vcn.id,
        displayName: name,
      },
      options,
    )
  const apiNsg = nsg('cloudlab-api')
  const workerNsg = nsg('cloudlab-workers')
  const podNsg = nsg('cloudlab-pods')
  const nlbNsg = nsg('cloudlab-nlb')
  const rules: oci.core.NetworkSecurityGroupSecurityRule[] = []
  const rule = (
    name: string,
    group: oci.core.NetworkSecurityGroup,
    direction: 'INGRESS' | 'EGRESS',
    cidr: string,
    port?: number,
  ) => {
    rules.push(
      new oci.core.NetworkSecurityGroupSecurityRule(
        name,
        {
          networkSecurityGroupId: group.id,
          direction,
          protocol: port === undefined ? 'all' : '6',
          stateless: false,
          ...(direction === 'INGRESS'
            ? { source: cidr, sourceType: 'CIDR_BLOCK' }
            : { destination: cidr, destinationType: 'CIDR_BLOCK' }),
          ...(port === undefined
            ? {}
            : { tcpOptions: { destinationPortRange: { min: port, max: port } } }),
        },
        options,
      ),
    )
  }
  settings.oci.operatorCidrs.forEach((cidr, index) => {
    rule(`api-admin-${index}`, apiNsg, 'INGRESS', cidr, 6443)
  })
  rule('api-workers', apiNsg, 'INGRESS', network.vcn, 6443)
  rule('api-worker-agent', apiNsg, 'INGRESS', network.vcn, 12250)
  rule('api-private-egress', apiNsg, 'EGRESS', network.vcn)
  rules.push(
    new oci.core.NetworkSecurityGroupSecurityRule(
      'api-oke-services',
      {
        networkSecurityGroupId: apiNsg.id,
        direction: 'EGRESS',
        protocol: '6',
        destination: allServices.cidrBlock,
        destinationType: 'SERVICE_CIDR_BLOCK',
        stateless: false,
        tcpOptions: { destinationPortRange: { min: 443, max: 443 } },
      },
      options,
    ),
  )
  rules.push(
    new oci.core.NetworkSecurityGroupSecurityRule(
      'api-worker-path-mtu',
      {
        networkSecurityGroupId: apiNsg.id,
        direction: 'INGRESS',
        protocol: '1',
        source: network.workerSubnet,
        sourceType: 'CIDR_BLOCK',
        stateless: false,
        icmpOptions: { type: 3, code: 4 },
      },
      options,
    ),
  )
  rule('workers-private', workerNsg, 'INGRESS', network.vcn)
  rule('workers-egress', workerNsg, 'EGRESS', '0.0.0.0/0')
  rule('pods-private', podNsg, 'INGRESS', network.vcn)
  rule('pods-egress', podNsg, 'EGRESS', '0.0.0.0/0')
  rule('nlb-https', nlbNsg, 'INGRESS', '0.0.0.0/0', ports.https)
  rule('nlb-backend', nlbNsg, 'EGRESS', network.workerSubnet, ports.node)
  rule('nlb-health', nlbNsg, 'EGRESS', network.workerSubnet, ports.health)
  rule('workers-source-preserved-https', workerNsg, 'INGRESS', '0.0.0.0/0', ports.node)
  for (const [name, group] of [
    ['workers', workerNsg],
    ['pods', podNsg],
  ] as const) {
    rules.push(
      new oci.core.NetworkSecurityGroupSecurityRule(
        `${name}-path-mtu`,
        {
          networkSecurityGroupId: group.id,
          direction: 'INGRESS',
          protocol: '1',
          source: '0.0.0.0/0',
          sourceType: 'CIDR_BLOCK',
          stateless: false,
          icmpOptions: { type: 3, code: 4 },
        },
        options,
      ),
    )
  }
  const cluster = new oci.containerengine.Cluster(
    'cloudlab',
    {
      compartmentId,
      name: 'cloudlab',
      vcnId: vcn.id,
      type: oke.type,
      kubernetesVersion,
      endpointConfig: { subnetId: publicSubnet.id, isPublicIpEnabled: true, nsgIds: [apiNsg.id] },
      clusterPodNetworkOptions: [{ cniType: 'OCI_VCN_IP_NATIVE' }],
      options: {
        serviceLbSubnetIds: [publicSubnet.id],
        kubernetesNetworkConfig: { servicesCidr: '10.96.0.0/16' },
        addOns: { isKubernetesDashboardEnabled: false, isTillerEnabled: false },
      },
    },
    { ...options, dependsOn: rules },
  )
  const nodePool = new oci.containerengine.NodePool(
    'cloudlab-a1',
    {
      compartmentId,
      clusterId: cluster.id,
      name: 'cloudlab-a1',
      kubernetesVersion: release.version,
      nodeShape: worker.shape,
      nodeShapeConfig: {
        ocpus: settings.oci.workerOcpus,
        memoryInGbs: settings.oci.workerMemoryGb,
      },
      nodeSourceDetails: {
        sourceType: 'IMAGE',
        imageId: release.image,
        bootVolumeSizeInGbs: String(settings.oci.workerBootGb ?? worker.defaultBootGb),
      },
      initialNodeLabels: [{ key: `${deploymentLabelPrefix(settings)}/media`, value: 'true' }],
      nodeConfigDetails: {
        size: settings.oci.workerCount,
        placementConfigs: [
          { availabilityDomain: settings.oci.availabilityDomain, subnetId: workerSubnet.id },
        ],
        nsgIds: [workerNsg.id],
        isPvEncryptionInTransitEnabled: true,
        nodePoolPodNetworkOptionDetails: {
          cniType: 'OCI_VCN_IP_NATIVE',
          maxPodsPerNode: (settings.oci.workerOcpus - 1) * worker.podsPerSecondaryVnic,
          podSubnetIds: [podSubnet.id],
          podNsgIds: [podNsg.id],
        },
      },
      nodeEvictionNodePoolSettings: {
        evictionGraceDuration: 'PT30M',
        isForceActionAfterGraceDuration: false,
        isForceDeleteAfterGraceDuration: false,
      },
    },
    options,
  )
  const configVolume = new oci.core.Volume(
    'cloudlab-media-config',
    {
      compartmentId,
      availabilityDomain: settings.oci.availabilityDomain,
      displayName: 'cloudlab-media-config',
      sizeInGbs: String(capacity.configGb),
      // Approved 2026-11-17: Lower Cost (0) starved the guards' 2 s status writes under Plex load.
      vpusPerGb: String(capacity.vpusPerGb),
      isAutoTuneEnabled: false,
    },
    { ...options, retainOnDelete: true },
  )
  return { cluster, nodePool, configVolume, publicSubnet, workerSubnet, podSubnet, nlbNsg }
}

export function numericBoxId(value: string) {
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('Hetzner Storage Box ID must be a positive safe decimal integer.')
  }
  return Number(value)
}

export function createStorage(
  storage: EnabledStorage,
  worker: oci.containerengine.NodePool,
  token: pulumi.Output<string>,
  existingPassword?: pulumi.Output<string>,
  priceCheck: typeof checkBoxPrice = checkBoxPrice,
) {
  if (storage.mode === 'adopt' && !existingPassword)
    throw new Error('Adoption requires the existing Box password.')
  const provider = new hcloud.Provider('cloudlab-storage', { token })
  // Declassify only the public type/price projection, never the credential.
  const quote = pulumi.unsecret(token.apply((value) => priceCheck(value, storage)))
  const password = (name: string) =>
    pulumi.secret(
      new random.RandomPassword(
        name,
        {
          length: 32,
          special: true,
          overrideSpecial: '_@-',
          minLower: 1,
          minUpper: 1,
          minNumeric: 1,
          minSpecial: 1,
        },
        { protect: true },
      ).result,
    )
  const rootPassword = storage.mode === 'adopt' ? existingPassword : password('cloudlab-box-root')
  if (!rootPassword) throw new Error('Box password is unavailable.')
  const viableWorker =
    storage.stage === 'maintain'
      ? pulumi.output('cloudlab-media')
      : worker.nodes.apply((nodes) => {
          if (nodes.length !== 1 || nodes[0]?.state !== 'ACTIVE') {
            throw new Error(
              'Storage activation requires exactly one ACTIVE OCI worker and independently verified Kubernetes readiness.',
            )
          }
          return 'cloudlab-media'
        })
  const box = new hcloud.StorageBox(
    'cloudlab-media',
    {
      name: viableWorker,
      location: storage.location,
      storageBoxType: quote.type,
      password: rootPassword,
      deleteProtection: true,
      accessSettings: {
        reachableExternally: true,
        sambaEnabled: true,
        sshEnabled: true,
        webdavEnabled: false,
        zfsEnabled: false,
      },
      ...(storage.snapshots === 0
        ? {}
        : { snapshotPlan: { hour: 3, minute: 0, maxSnapshots: storage.snapshots } }),
      labels: { 'managed-by': 'pulumi', project: 'cloudlab' },
    },
    {
      provider,
      protect: true,
      retainOnDelete: true,
      dependsOn: [worker],
      ...(storage.mode === 'adopt'
        ? {
            import: z.number().int().positive().parse(storage.existingId).toString(),
            ignoreChanges: ['password', 'sshKeys'],
          }
        : {}),
    },
  )
  const writerPassword = password('cloudlab-media-writer')
  const readerPassword = password('cloudlab-media-reader')
  const subaccount = (
    name: string,
    homeDirectory: string,
    readonly: boolean,
    secret: pulumi.Output<string>,
  ) =>
    new hcloud.StorageBoxSubaccount(
      name,
      {
        storageBoxId: box.id.apply(numericBoxId),
        homeDirectory,
        password: secret,
        description: name,
        accessSettings: {
          readonly,
          sambaEnabled: true,
          reachableExternally: true,
          sshEnabled: false,
          webdavEnabled: false,
        },
      },
      { provider, protect: true, retainOnDelete: true },
    )
  const writer = subaccount('cloudlab-media-writer', 'data', false, writerPassword)
  const reader = subaccount('cloudlab-media-reader', 'data/media', true, readerPassword)
  return { box, writer, reader, rootPassword, writerPassword, readerPassword, quote }
}
