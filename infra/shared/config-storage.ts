import { z } from 'zod'
import { storage } from '../contract.json'
import { ocid } from './settings.js'

export const configCapacity = `${storage.configGb}Gi`
export const configVolumeSchema = z.object({
  id: ocid('volume'),
  'compartment-id': ocid('compartment'),
  'availability-domain': z.string(),
  'lifecycle-state': z.literal('AVAILABLE'),
  'size-in-gbs': z.literal(storage.configGb),
  'vpus-per-gb': z.union([z.literal(0), z.literal(storage.vpusPerGb)]),
  'is-auto-tune-enabled': z.boolean().nullable().optional(),
  'autotune-policies': z.array(z.unknown()).nullable().optional(),
})

export function assertConfigAttachment(value: unknown, workerId?: string) {
  const attachments = z
    .array(
      z.object({
        'lifecycle-state': z.string(),
        'attachment-type': z.string(),
        'is-pv-encryption-in-transit-enabled': z.boolean(),
        'instance-id': z.string().optional(),
      }),
    )
    .parse(value)
  const active = attachments.filter((attachment) => attachment['lifecycle-state'] !== 'DETACHED')
  if (
    active.length !== 1 ||
    active[0]?.['lifecycle-state'] !== 'ATTACHED' ||
    active[0]?.['attachment-type'] !== 'paravirtualized' ||
    !active[0]?.['is-pv-encryption-in-transit-enabled'] ||
    (workerId !== undefined && active[0]?.['instance-id'] !== workerId)
  ) {
    throw new Error('Actual config-volume attachment/encryption differs from the reviewed shape.')
  }
}

export function assertReplacementConfigWorker(input: {
  reviewedAt: string
  now: number
  replacementVerified: boolean
  workerInstanceId: string
  previousWorkerInstanceId: string
  originalWorkerId: string
  nodeProviderId: string
}) {
  const age = input.now - Date.parse(input.reviewedAt)
  if (
    !Number.isFinite(age) ||
    age < 0 ||
    age > 60 * 60_000 ||
    !input.replacementVerified ||
    !input.workerInstanceId ||
    input.workerInstanceId === input.originalWorkerId ||
    input.previousWorkerInstanceId !== input.originalWorkerId ||
    input.nodeProviderId !== input.workerInstanceId
  )
    throw new Error('Config verification requires a fresh, matching replacement worker audit.')
}

export function assertConfigBindings(pv: unknown, pvc: unknown, volumeId: string, zone: string) {
  const volume = z
    .object({
      metadata: z.object({ name: z.literal(storage.claim) }),
      status: z.object({ phase: z.literal('Bound') }),
      spec: z.object({
        capacity: z.object({ storage: z.literal(configCapacity) }),
        accessModes: z.tuple([z.literal('ReadWriteOnce')]),
        persistentVolumeReclaimPolicy: z.literal('Retain'),
        storageClassName: z.literal('').optional(),
        claimRef: z.object({ name: z.literal(storage.claim), namespace: z.literal('media') }),
        csi: z.object({
          driver: z.literal('blockvolume.csi.oraclecloud.com'),
          volumeHandle: z.literal(volumeId),
          fsType: z.literal('ext4'),
        }),
        nodeAffinity: z.object({
          required: z.object({
            nodeSelectorTerms: z.array(
              z.object({
                matchExpressions: z.array(
                  z.object({ key: z.string(), operator: z.string(), values: z.array(z.string()) }),
                ),
              }),
            ),
          }),
        }),
      }),
    })
    .parse(pv)
  z.object({
    metadata: z.object({ name: z.literal(storage.claim), namespace: z.literal('media') }),
    status: z.object({ phase: z.literal('Bound') }),
    spec: z.object({
      volumeName: z.literal(storage.claim),
      storageClassName: z.literal('').optional(),
      accessModes: z.tuple([z.literal('ReadWriteOnce')]),
      resources: z.object({ requests: z.object({ storage: z.literal(configCapacity) }) }),
    }),
  }).parse(pvc)
  const terms = volume.spec.nodeAffinity.required.nodeSelectorTerms
  if (
    terms.length !== 1 ||
    terms[0]?.matchExpressions.length !== 1 ||
    terms[0]?.matchExpressions[0]?.key !== 'topology.kubernetes.io/zone' ||
    terms[0]?.matchExpressions[0]?.operator !== 'In' ||
    terms[0]?.matchExpressions[0]?.values.length !== 1 ||
    terms[0]?.matchExpressions[0]?.values[0] !== zone
  )
    throw new Error('Config-volume node affinity differs from the reviewed availability domain.')
}
