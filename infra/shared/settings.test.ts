import { expect, test } from 'bun:test'
import { ocid, settingsSchema } from './settings.js'

test('Regional OCI resource identifiers accept the region hyphens without accepting another kind', () => {
  const volume = 'ocid1.volume.oc1.eu-frankfurt-1.example'
  expect(ocid('volume').safeParse(volume).success).toBe(true)
  expect(ocid('cluster').safeParse(volume).success).toBe(false)
  expect(ocid('volume').safeParse(`${volume}/extra`).success).toBe(false)
})

test('Availability domains preserve a private tenancy prefix while restricting region and quota syntax', () => {
  const domain = settingsSchema.shape.oci.shape.availabilityDomain
  expect(domain.safeParse('TEST:EU-FRANKFURT-1-AD-2').success).toBe(true)
  expect(domain.safeParse('TEST:US-ASHBURN-1-AD-1').success).toBe(false)
  expect(domain.safeParse("TEST:EU-FRANKFURT-1-AD-1' OR true").success).toBe(false)
})
