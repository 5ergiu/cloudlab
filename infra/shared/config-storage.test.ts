import { expect, test } from 'bun:test'
import {
  assertConfigAttachment,
  assertConfigBindings,
  assertReplacementConfigWorker,
  configVolumeSchema,
} from './config-storage.js'

test('Config volume accepts both reviewed performance levels but rejects unapproved changes', () => {
  const volume = {
    id: 'ocid1.volume.oc1.eu-frankfurt-1.example',
    'compartment-id': 'ocid1.compartment.oc1..example',
    'availability-domain': 'example',
    'lifecycle-state': 'AVAILABLE',
    'size-in-gbs': 50,
    'vpus-per-gb': 0,
  }
  expect(configVolumeSchema.safeParse(volume).success).toBe(true)
  expect(configVolumeSchema.safeParse({ ...volume, 'vpus-per-gb': 10 }).success).toBe(true)
  expect(configVolumeSchema.safeParse({ ...volume, 'vpus-per-gb': 20 }).success).toBe(false)
  expect(configVolumeSchema.safeParse({ ...volume, 'size-in-gbs': 100 }).success).toBe(false)
})

const attached = {
  'lifecycle-state': 'ATTACHED',
  'attachment-type': 'paravirtualized',
  'is-pv-encryption-in-transit-enabled': true,
}

test('Config storage permits detached history but requires exactly one encrypted active attachment', () => {
  expect(() =>
    assertConfigAttachment([{ ...attached, 'lifecycle-state': 'DETACHED' }, attached]),
  ).not.toThrow()
  for (const invalid of [
    [],
    [attached, attached],
    [{ ...attached, 'lifecycle-state': 'ATTACHING' }],
    [attached, { ...attached, 'lifecycle-state': 'DETACHING' }],
    [{ ...attached, 'attachment-type': 'iscsi' }],
    [{ ...attached, 'is-pv-encryption-in-transit-enabled': false }],
  ]) {
    expect(() => assertConfigAttachment(invalid)).toThrow()
  }
  expect(() =>
    assertConfigAttachment([{ ...attached, 'instance-id': 'worker' }], 'worker'),
  ).not.toThrow()
  expect(() => assertConfigAttachment([{ ...attached, 'instance-id': 'old' }], 'worker')).toThrow()
  expect(() => assertConfigAttachment([attached], 'worker')).toThrow()
})

test('Replacement verification requires a fresh audit and matching provider identity', () => {
  const now = Date.parse('2026-11-18T10:00:00Z')
  const review = {
    reviewedAt: '2026-11-18T09:30:00Z',
    now,
    replacementVerified: true,
    workerInstanceId: 'new',
    previousWorkerInstanceId: 'old',
    originalWorkerId: 'old',
    nodeProviderId: 'new',
  }
  expect(() => assertReplacementConfigWorker(review)).not.toThrow()
  for (const change of [
    { reviewedAt: '2026-11-18T08:59:59Z' },
    { reviewedAt: '2026-11-18T10:00:01Z' },
    { replacementVerified: false },
    { previousWorkerInstanceId: 'other' },
    { workerInstanceId: 'old', nodeProviderId: 'old' },
    { nodeProviderId: 'other' },
  ]) {
    expect(() => assertReplacementConfigWorker({ ...review, ...change })).toThrow()
  }
})

test('Read-only config verification requires the original retained, bound volume and topology', () => {
  const pv = {
    metadata: { name: 'media-config' },
    status: { phase: 'Bound' },
    spec: {
      capacity: { storage: '50Gi' },
      accessModes: ['ReadWriteOnce'],
      persistentVolumeReclaimPolicy: 'Retain',
      storageClassName: '',
      claimRef: { name: 'media-config', namespace: 'media' },
      csi: { driver: 'blockvolume.csi.oraclecloud.com', volumeHandle: 'volume', fsType: 'ext4' },
      nodeAffinity: {
        required: {
          nodeSelectorTerms: [
            {
              matchExpressions: [
                { key: 'topology.kubernetes.io/zone', operator: 'In', values: ['ad'] },
              ],
            },
          ],
        },
      },
    },
  }
  const pvc = {
    metadata: { name: 'media-config', namespace: 'media' },
    status: { phase: 'Bound' },
    spec: {
      volumeName: 'media-config',
      storageClassName: '',
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: '50Gi' } },
    },
  }
  expect(() => assertConfigBindings(pv, pvc, 'volume', 'ad')).not.toThrow()
  const { storageClassName: _, ...withoutStorageClass } = pv.spec
  expect(() =>
    assertConfigBindings({ ...pv, spec: withoutStorageClass }, pvc, 'volume', 'ad'),
  ).not.toThrow()
  expect(() => assertConfigBindings(pv, pvc, 'other', 'ad')).toThrow()
  expect(() => assertConfigBindings(pv, pvc, 'volume', 'other')).toThrow()
  expect(() =>
    assertConfigBindings({ ...pv, status: { phase: 'Released' } }, pvc, 'volume', 'ad'),
  ).toThrow()
  expect(() =>
    assertConfigBindings(
      pv,
      { ...pvc, spec: { ...pvc.spec, volumeName: 'other' } },
      'volume',
      'ad',
    ),
  ).toThrow()
})
