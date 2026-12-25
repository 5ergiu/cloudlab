import { z } from 'zod'

import { pythonGlibc } from '../../kubernetes/gitops/media-images.json'

export const probeImage = z
  .string()
  .regex(/^docker\.io\/library\/python@sha256:[a-f0-9]{64}$/)
  .parse(pythonGlibc.image)

const kubeconfigSchema = z.object({
  'current-context': z.string(),
  contexts: z.array(z.object({ name: z.string(), context: z.object({ user: z.string() }) })),
  users: z.array(
    z.object({
      name: z.string(),
      user: z.object({ exec: z.object({ command: z.string(), args: z.array(z.string()) }) }),
    }),
  ),
})

export function assertKubeconfigBinding(value: unknown, clusterId: string, profile: string) {
  const config = kubeconfigSchema.parse(value)
  const contexts = config.contexts.filter((entry) => entry.name === config['current-context'])
  const users = config.users.filter((entry) => entry.name === contexts[0]?.context.user)
  const user = users[0]?.user
  const args = user?.exec.args ?? []
  const argument = (flag: string) => {
    const index = args.indexOf(flag)
    if (args.some((arg) => arg.startsWith(`${flag}=`))) return undefined
    return index < 0 || args.lastIndexOf(flag) !== index ? undefined : args[index + 1]
  }
  if (
    contexts.length !== 1 ||
    users.length !== 1 ||
    user?.exec.command !== 'oci' ||
    argument('--cluster-id') !== clusterId ||
    argument('--profile') !== profile ||
    argument('--auth') !== 'api_key'
  ) {
    throw new Error('Kubeconfig does not explicitly bind the verified cluster and operator.')
  }
}

type Run = (
  command: string,
  name: string,
  args: string[],
  input?: string,
  timeout?: number,
) => string

export function verifiedKubectl(run: Run, kubeconfig: string, clusterId: string, profile: string) {
  function kubectl(name: string, args: string[], input?: string, timeout = 60000) {
    return run(
      'kubectl',
      name,
      ['--kubeconfig', kubeconfig, `--request-timeout=${Math.ceil(timeout / 1000)}s`, ...args],
      input,
      timeout,
    )
  }
  assertKubeconfigBinding(
    JSON.parse(kubectl('context', ['config', 'view', '-o', 'json'])),
    clusterId,
    profile,
  )
  return kubectl
}
