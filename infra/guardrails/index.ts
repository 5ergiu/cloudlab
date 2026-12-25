import { resolve } from 'node:path'
import * as oci from '@pulumi/oci'
import * as pulumi from '@pulumi/pulumi'
import { ociProviderArgs, privateFile, verifyRuntime } from '../shared/runtime.js'
import { loadSettings } from '../shared/settings.js'
import { createGuardrails } from './resources.js'

const repoRoot = resolve(__dirname, '../..')
const settings = loadSettings(
  privateFile(new pulumi.Config('cloudlab').require('settingsFile'), repoRoot),
)
verifyRuntime(settings, 'guardrails', repoRoot)
const provider = new oci.Provider(
  'cloudlab-admin',
  ociProviderArgs(settings, 'guardrails', repoRoot),
)
const resources = createGuardrails(settings, provider)

export const compartmentId = resources.compartment.id
export const quotaId = resources.quotas.id
export const region = settings.oci.region
export const availabilityDomain = settings.oci.availabilityDomain
