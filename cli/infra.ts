import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { z } from 'zod'
import { verifyBootstrapPreview } from '../infra/bootstrap/preview.js'
import { verifyGuardrailsPreview } from '../infra/guardrails/preview.js'
import {
  verifyControlPlaneUpgradePreview,
  verifyPreview,
  verifyWorkerUpgradePreview,
} from '../infra/shared/preview.js'
import {
  ociProviderArgs,
  privateFile,
  verifyPulumiCloudBackend,
  verifyRuntime,
} from '../infra/shared/runtime.js'
import { assertQualified, QualificationError } from '../infra/shared/safety.js'
import { loadSettings } from '../infra/shared/settings.js'
import { reviewedWorkerImage } from '../infra/shared/worker-preview.js'

const repoRoot = resolve(__dirname, '..')
const usage =
  'Usage: cloudlab infra preview <bootstrap|guardrails|cloudlab|cloudlab-control-plane-preview|cloudlab-worker-preview> <settings-file> <private-preview-json> [bootstrap-public-key-or-worker-review]'

function checkPreview([role, settingsFile, previewFile, reviewFile, ...extra]: string[]) {
  const needsReview = role === 'bootstrap' || role === 'cloudlab-worker-preview'
  if (
    !settingsFile ||
    !previewFile ||
    needsReview !== Boolean(reviewFile) ||
    extra.length ||
    (!needsReview &&
      role !== 'guardrails' &&
      role !== 'cloudlab' &&
      role !== 'cloudlab-control-plane-preview')
  ) {
    throw new QualificationError([usage])
  }
  const settings = loadSettings(privateFile(settingsFile, repoRoot))
  const contents = readFileSync(privateFile(previewFile, repoRoot), 'utf8')
  if (role === 'bootstrap' && reviewFile) {
    if (
      !settings.authorization.administrativeChanges ||
      settings.oci.adminAuth !== 'SecurityToken'
    ) {
      throw new QualificationError([
        'Bootstrap requires authorization and temporary SecurityToken administration.',
      ])
    }
    verifyPulumiCloudBackend(repoRoot)
    return verifyBootstrapPreview(
      contents,
      settings,
      readFileSync(privateFile(reviewFile, repoRoot), 'utf8'),
    )
  }
  assertQualified(settings, role === 'guardrails' ? 'guardrails' : 'cloudlab')
  switch (role) {
    case 'guardrails':
      return verifyGuardrailsPreview(contents, settings)
    case 'cloudlab':
      return verifyPreview(contents, settings)
    case 'cloudlab-control-plane-preview':
      return verifyControlPlaneUpgradePreview(contents, settings)
    case 'cloudlab-worker-preview':
      if (reviewFile) {
        const image = reviewedWorkerImage(reviewFile, settings.oci.region, repoRoot)
        return verifyWorkerUpgradePreview(contents, settings, image)
      }
  }
  throw new QualificationError([usage])
}

export function preview(args: string[]) {
  try {
    const { events } = checkPreview(args)
    console.log(
      `Checked ${events} preview events. This does not establish live billing or authorize application.`,
    )
    return 0
  } catch (error) {
    // File, JSON and schema errors can contain private paths, inputs or expected values.
    console.error(
      error instanceof QualificationError
        ? error.message
        : 'Preview check failed. Check private files, settings and resource inputs.',
    )
    return 1
  }
}
export function doctor(args: string[]) {
  if (args.length > 1) {
    console.error('Usage: cloudlab infra doctor [settings]')
    return 2
  }
  const settingsFile = args[0] ?? resolve(homedir(), '.config/cloudlab-example/settings.json')
  try {
    const settings = loadSettings(settingsFile)
    verifyRuntime(settings, 'cloudlab', repoRoot)
    ociProviderArgs(settings, 'cloudlab', repoRoot)
    console.log(
      'Local qualification checks passed. Live entitlement, quota, storage and playback checks remain separate.',
    )
    return 0
  } catch (error) {
    if (error instanceof QualificationError) {
      for (const failure of error.failures) console.error(failure)
    } else if (error instanceof z.ZodError) {
      console.error('Settings failed strict schema validation.')
      for (const issue of error.issues) console.error(`${issue.path.join('.')}: ${issue.message}`)
    } else if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      console.error(
        'A required local configuration, evidence, state or credential file is missing.',
      )
    } else {
      throw error
    }
    return 1
  }
}
