import { z } from 'zod'

export function readRootApplication(json: string, repoURL: string) {
  if (!json.trim()) return undefined
  const root = z
    .object({
      metadata: z.object({ resourceVersion: z.string().min(1) }),
      spec: z.object({
        project: z.literal('cloudlab'),
        syncPolicy: z.object({
          automated: z.object({
            enabled: z.literal(true).nullish(),
            selfHeal: z.literal(true),
            prune: z.literal(true),
          }),
        }),
        source: z.object({
          path: z.literal('kubernetes/gitops'),
          repoURL: z.literal(repoURL),
          targetRevision: z.literal('main'),
          helm: z.object({
            valuesObject: z
              .object({
                repoURL: z.literal(repoURL),
                storage: z.object({ enabled: z.boolean() }).passthrough().optional(),
                githubRunners: z
                  .object({ values: z.object({ router: z.unknown().optional() }) })
                  .passthrough()
                  .optional(),
              })
              .passthrough(),
          }),
        }),
      }),
    })
    .safeParse(JSON.parse(json))
  if (!root.success)
    throw new Error(
      'Unexpected root Application. Check repository, revision, auto-sync and values.',
    )
  return {
    version: root.data.metadata.resourceVersion,
    values: root.data.spec.source.helm.valuesObject,
  }
}

export type Component =
  | 'storage'
  | 'backup'
  | 'publicIngress'
  | 'observability'
  | 'tailscale'
  | 'robusta'
  | 'githubRunners'
  | 'mediaOwnership'
  | 'apps'

export function activationPatch(
  current: ReturnType<typeof readRootApplication>,
  changes: Partial<Record<Component, Record<string, unknown>>>,
) {
  if (
    !changes.storage &&
    !current?.values.storage?.enabled &&
    (changes.mediaOwnership || changes.backup || changes.publicIngress || changes.apps)
  ) {
    throw new Error('Activate storage first or include --storage.')
  }
  const router = current?.values.githubRunners?.values.router
  if (changes.githubRunners && router && !changes.githubRunners.router) {
    changes = { ...changes, githubRunners: { ...changes.githubRunners, router } }
  }
  const components = Object.fromEntries<Record<string, unknown>>(
    Object.entries(changes).map(([name, values]) => {
      // The chart owns versions and defaults. Only component inputs belong in the root.
      if (name === 'observability' || name === 'robusta') {
        values = { ...values }
        delete values.chart
      }
      return [name, { enabled: true, values }]
    }),
  )
  if (!current) return { components }
  // Keep the entire unselected portion of the live Application untouched.
  const patch = [
    { op: 'test', path: '/metadata/resourceVersion', value: current.version },
    ...Object.entries(components).map(([name, value]) => ({
      op: 'add',
      path: `/spec/source/helm/valuesObject/${name}`,
      value,
    })),
  ]
  return { components, patch }
}
