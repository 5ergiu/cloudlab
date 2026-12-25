import { expect, test } from 'bun:test'
import { assertKubeconfigBinding, verifiedKubectl } from './kubernetes.js'

function config(args: string[]) {
  return {
    'current-context': 'cloudlab',
    contexts: [{ name: 'cloudlab', context: { user: 'operator' } }],
    users: [{ name: 'operator', user: { exec: { command: 'oci', args } } }],
  }
}

test('Kubernetes writes require the explicit verified operator API-key context', () => {
  const args = ['--cluster-id', 'cluster', '--profile', 'operator', '--auth', 'api_key']
  expect(() => assertKubeconfigBinding(config(args), 'cluster', 'operator')).not.toThrow()
  for (const invalid of [
    args.slice(0, 4),
    [...args.slice(0, 5), 'security_token'],
    ['--cluster-id', 'different', ...args.slice(2)],
    [...args, '--profile', 'administrator'],
    [...args, '--profile=administrator'],
  ]) {
    expect(() => assertKubeconfigBinding(config(invalid), 'cluster', 'operator')).toThrow()
  }
})

test('ambiguous cluster contexts and operator definitions are rejected', () => {
  const valid = config(['--cluster-id', 'cluster', '--profile', 'operator', '--auth', 'api_key'])
  for (const key of ['contexts', 'users'] as const) {
    const duplicate = { ...valid, [key]: [...valid[key], ...valid[key]] }
    expect(() => assertKubeconfigBinding(duplicate, 'cluster', 'operator')).toThrow()
  }
})

test('verified kubectl checks context first and propagates the file, input and timeout', () => {
  const calls: unknown[][] = []
  const run = (...args: unknown[]) => {
    calls.push(args)
    return JSON.stringify(
      config(['--cluster-id', 'cluster', '--profile', 'operator', '--auth', 'api_key']),
    )
  }
  expect(() => verifiedKubectl(run, '/example', 'other', 'operator')).toThrow()
  expect(calls).toHaveLength(1)
  const kubectl = verifiedKubectl(run, '/example', 'cluster', 'operator')
  kubectl('probe', ['apply', '-f', '-'], 'manifest', 30001)
  expect(calls.slice(1)).toEqual([
    [
      'kubectl',
      'context',
      ['--kubeconfig', '/example', '--request-timeout=60s', 'config', 'view', '-o', 'json'],
      undefined,
      60000,
    ],
    [
      'kubectl',
      'probe',
      ['--kubeconfig', '/example', '--request-timeout=31s', 'apply', '-f', '-'],
      'manifest',
      30001,
    ],
  ])
})
