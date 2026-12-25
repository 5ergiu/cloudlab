import { z } from 'zod'
import { QualificationError } from './safety.js'

const inputState = z.object({
  inputs: z.record(z.string(), z.unknown()),
  protect: z.boolean().optional(),
  retainOnDelete: z.boolean().optional(),
})
const step = z.object({
  op: z.string().min(1),
  type: z.string().min(1),
  urn: z.string(),
  diffs: z.array(z.string()).optional(),
  new: inputState.nullish(),
  old: inputState.nullish(),
})
const eventSchema = z.object({
  sequence: z.number().int().nonnegative(),
  resourcePreEvent: z.object({ metadata: step, planning: z.literal(true) }).optional(),
  diagnosticEvent: z.object({ severity: z.string() }).optional(),
  summaryEvent: z.object({ maybeCorrupt: z.boolean() }).optional(),
  errorEvent: z.unknown().optional(),
  resOpFailedEvent: z.unknown().optional(),
})

type Project = 'cloudlab-bootstrap' | 'cloudlab-guardrails' | 'cloudlab'

function parseEvent(line: string) {
  try {
    return eventSchema.parse(JSON.parse(line))
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) {
      throw new QualificationError(['Preview is not a valid complete Pulumi JSON event stream.'])
    }
    throw error
  }
}

// Keep only the resource steps needed by the policy. Sequence numbers, not
// physical line order, establish the order of concurrently delivered events.
export function parsePreview(jsonLines: string, project: Project) {
  const sequences = new Set<number>()
  const steps: z.infer<typeof step>[] = []
  let stack: string | undefined
  let summary: number | undefined
  let lastResource = -1
  for (const line of jsonLines.split(/\r?\n/)) {
    if (!line.trim()) continue
    const event = parseEvent(line)
    if (sequences.has(event.sequence)) {
      throw new QualificationError(['Preview has duplicate event sequence numbers.'])
    }
    sequences.add(event.sequence)
    if (
      event.summaryEvent?.maybeCorrupt ||
      event.diagnosticEvent?.severity === 'error' ||
      event.resOpFailedEvent !== undefined ||
      event.errorEvent !== undefined
    ) {
      throw new QualificationError([
        'Expected a successful preview without errors or corrupt state.',
      ])
    }
    if (event.summaryEvent) {
      if (summary !== undefined) throw new QualificationError(['Preview has multiple summaries.'])
      summary = event.sequence
    }
    if (!event.resourcePreEvent) continue
    const metadata = event.resourcePreEvent.metadata
    const [prefix, owner, qualifiedType, name] = metadata.urn.split('::')
    if (
      !prefix?.startsWith('urn:pulumi:') ||
      prefix === 'urn:pulumi:' ||
      owner !== project ||
      !name ||
      qualifiedType?.split('$').at(-1) !== metadata.type ||
      (stack !== undefined && prefix !== stack)
    ) {
      throw new QualificationError([
        'Preview resource URNs must match one stack, the selected project and resource type.',
      ])
    }
    stack = prefix
    steps.push(metadata)
    lastResource = Math.max(lastResource, event.sequence)
  }
  if (summary === undefined || !steps.length || lastResource >= summary) {
    throw new QualificationError([
      'Preview is truncated or lacks resource steps before its summary.',
    ])
  }
  return { events: sequences.size, steps }
}
