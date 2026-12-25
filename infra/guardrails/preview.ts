import { parsePreview } from '../shared/preview-events.js'
import { QualificationError, quotaStatements } from '../shared/safety.js'
import type { Settings } from '../shared/settings.js'

const guardrails = new Map([
  ['oci:Identity/compartment:Compartment', 1],
  ['oci:Identity/policy:Policy', 2],
  ['oci:Limits/quota:Quota', 1],
  ['oci:Budget/budget:Budget', 1],
  ['oci:Budget/rule:Rule', 1],
])

export function verifyGuardrailsPreview(jsonLines: string, settings: Settings) {
  const { events, steps } = parsePreview(jsonLines, 'cloudlab-guardrails')
  const remaining = new Map(guardrails)
  for (const { type, op, new: state } of steps) {
    if (!state || !['same', 'create', 'update', 'read'].includes(op)) {
      throw new QualificationError(['Unapproved guardrails operation or missing new state.'])
    }
    if (type === 'pulumi:pulumi:Stack') continue
    const input = state.inputs
    if (type === 'pulumi:providers:oci') {
      if (
        input.region !== settings.oci.region ||
        input.auth !== settings.oci.adminAuth ||
        input.configFileProfile !== settings.oci.adminProfile
      ) {
        throw new QualificationError([
          'Guardrails require the reviewed administrative OCI provider.',
        ])
      }
      continue
    }
    const count = remaining.get(type)
    if (!count || !state.protect) {
      throw new QualificationError(['Unexpected, duplicate or unprotected guardrails resource.'])
    }
    remaining.set(type, count - 1)
    if (type !== 'oci:Budget/rule:Rule' && input.compartmentId !== settings.oci.tenancyOcid) {
      throw new QualificationError(['Guardrails must target the reviewed tenancy.'])
    }
    // Later quota statements can override earlier ones. Order is significant.
    if (
      type === 'oci:Limits/quota:Quota' &&
      JSON.stringify(input.statements) !== JSON.stringify(quotaStatements(settings))
    ) {
      throw new QualificationError(['Quota statements differ from the qualified envelope.'])
    }
  }
  if ([...remaining.values()].some((count) => count !== 0)) {
    throw new QualificationError([
      'Incomplete guardrails preview. Capture all unchanged resources.',
    ])
  }
  return { events }
}
