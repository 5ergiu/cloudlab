import { storage as capacity, oke, worker } from '../contract.json'
import { decimal4Units, type Settings } from './settings.js'

export class QualificationError extends Error {
  constructor(public readonly failures: readonly string[]) {
    super(failures.join('\n'))
    this.name = 'QualificationError'
  }
}

// These are paired, manually qualified Frankfurt releases. Never mix a worker image and version.
export const { version: kubernetesVersion, image: workerImageOcid } = oke.current
export const { version: previousKubernetesVersion, image: previousWorkerImageOcid } = oke.previous
// The control-plane stage upgrades only the cluster and holds the pool on its previous version and image.
export function upgradeStage(selection: string | undefined) {
  if (selection === undefined || selection === 'control-plane') return selection
  throw new QualificationError(['Unknown upgrade stage.'])
}

export function workerRelease(stage?: 'control-plane' | 'worker') {
  return stage === 'control-plane' ? oke.previous : oke.current
}

export function storageEnvelope(
  bootGb: number,
  configGb: number,
  recovery: 'parallel' | 'staged' = 'parallel',
) {
  if (
    ![bootGb, configGb].every(
      (value) => Number.isSafeInteger(value) && value >= capacity.minimumVolumeGb,
    )
  ) {
    throw new QualificationError([
      'OCI boot/config volumes must be explicit whole GB allocations of at least 50 GB.',
    ])
  }
  const allocatedGb = bootGb + configGb
  // Staged recovery never retains two boot disks: replace the worker before restoring config.
  const restorePeakGb = allocatedGb + (recovery === 'staged' ? configGb : bootGb + configGb)
  if (restorePeakGb > capacity.totalGb) {
    throw new QualificationError([
      'The selected worker and config recovery sequence exceeds the shared 200 GB allowance.',
    ])
  }
  return { allocatedGb, restorePeakGb, unallocatedGb: capacity.totalGb - allocatedGb }
}

export function qualificationFailures(
  settings: Settings,
  role: 'guardrails' | 'cloudlab',
  now = new Date(),
): string[] {
  const { oci, ociCost, evidence, authorization, storage, dns } = settings
  const failures: string[] = []
  const required = [
    'paygAllowanceConfirmed',
    'ociCostEstimateVerified',
    'sharedAllowancesAudited',
    'independentRecoveryVerified',
  ] as const
  for (const key of required) {
    if (!evidence[key]) failures.push(`Unqualified: ${key}.`)
  }
  const estimate = ociCost.estimatedMonthlyGrossEur
  if (estimate === null) {
    failures.push(
      'A reviewed gross monthly OCI cost estimate, including boot performance, is required.',
    )
  } else if (decimal4Units(estimate) > decimal4Units(ociCost.maxMonthlyGrossEur)) {
    failures.push('The gross monthly OCI estimate exceeds the explicitly approved ceiling.')
  }
  if (
    !evidence.balancedBootConfirmedFree &&
    (!evidence.ociCostEstimateVerified || estimate === null || decimal4Units(estimate) === 0n)
  ) {
    failures.push('Unqualified: balancedBootConfirmedFree.')
    failures.push(
      'Alternatively, verify a positive boot-inclusive estimate within the approved OCI ceiling.',
    )
  }
  if (!evidence.file || !evidence.sha256 || !evidence.reviewedAt) {
    failures.push('A private, reviewed, SHA-256-pinned evidence bundle is required.')
  } else {
    const age = now.getTime() - Date.parse(evidence.reviewedAt)
    if (age < 0 || age > 30 * 86400_000)
      failures.push('Evidence is future-dated or older than 30 days.')
  }
  if (oci.adminProfile === oci.operatorProfile)
    failures.push('Administrative and operational profiles must differ.')
  if (oci.allowanceMemoryHours !== oci.allowanceOcpuHours * worker.memoryPerOcpuGb) {
    failures.push('A1 allowance meters must use the same qualified entitlement tier.')
  }
  if (oci.workerMemoryGb !== oci.workerOcpus * worker.memoryPerOcpuGb)
    failures.push('Use the bounded 2/12 or 4/24 worker.')
  if (
    744 * oci.workerOcpus > oci.allowanceOcpuHours ||
    744 * oci.workerMemoryGb > oci.allowanceMemoryHours
  ) {
    failures.push('Worker sizing exceeds the qualified allowance in a 744-hour month.')
  }
  if (role === 'guardrails') {
    if (!authorization.administrativeChanges)
      failures.push('Administrative changes are not authorized.')
  } else {
    if (!authorization.ociProvisioning) failures.push('OCI provisioning is not authorized.')
    if (!evidence.operatorIdentityVerified)
      failures.push('The operational identity is not qualified.')
    if (!evidence.effectiveQuotasVerified)
      failures.push('Effective root/AD/region quotas are not verified.')
    if (
      storage.enabled &&
      storage.stage === 'activate' &&
      (!evidence.workerViable || oci.workerCount !== 1)
    ) {
      failures.push('Activate BX11 only after a viable OCI worker has been verified.')
    }
    if (dns.enabled && (!evidence.platformVerified || !evidence.workerViable)) {
      failures.push(
        'Publish media DNS only after the worker, NLB and secured platform are verified.',
      )
    }
  }
  const bootGb = settings.oci.workerBootGb ?? worker.defaultBootGb
  storageEnvelope(bootGb, capacity.configGb, bootGb === worker.largeBootGb ? 'staged' : 'parallel')
  return failures
}

export function assertQualified(settings: Settings, role: 'guardrails' | 'cloudlab') {
  const failures = qualificationFailures(settings, role)
  if (failures.length) throw new QualificationError(failures)
}

export function quotaStatements(settings: Settings): string[] {
  const selected = `where request.ad = '${settings.oci.availabilityDomain}'`
  return [
    'zero compute-core quotas /*/ in tenancy',
    `set compute-core quota standard-a1-core-count to ${settings.oci.workerOcpus} in tenancy ${selected}`,
    `set compute-core quota standard-a1-core-regional-count to ${settings.oci.workerOcpus} in tenancy where request.region = '${settings.oci.region}'`,
    'zero compute-memory quotas /*/ in tenancy',
    `set compute-memory quota standard-a1-memory-count to ${settings.oci.workerMemoryGb} in tenancy ${selected}`,
    `set compute-memory quota standard-a1-memory-regional-count to ${settings.oci.workerMemoryGb} in tenancy where request.region = '${settings.oci.region}'`,
    'zero block-storage quotas /*/ in tenancy',
    `set block-storage quota total-storage-gb to ${capacity.totalGb} in tenancy ${selected}`,
    // This quota counts data volumes, not boot volumes: current config plus one restore.
    `set block-storage quota volume-count to 2 in tenancy ${selected}`,
    'zero container-engine quota cluster-count in tenancy',
    "set container-engine quota cluster-count to 1 in tenancy where request.region = 'eu-frankfurt-1'",
    'zero container-engine quota enhanced-cluster-count in tenancy',
    'zero container-engine quota virtual-node-count in tenancy',
    'zero load-balancer quotas /*/ in tenancy',
    'zero network-load-balancer-api quota max-nlb-flexible-count in tenancy',
    "set network-load-balancer-api quota max-nlb-flexible-count to 1 in tenancy where request.region = 'eu-frankfurt-1'",
  ]
}
