import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { commands } from '../cli/cloudlab.js'

const root = resolve(__dirname, '..')
function run(...args: string[]) {
  return spawnSync(process.execPath, ['run', 'cli/cloudlab.ts', ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10000,
  })
}

test('All compatibility commands point to registered Cloudlab handlers', () => {
  const scripts: Record<string, string> = JSON.parse(
    readFileSync(resolve(root, 'package.json'), 'utf8'),
  ).scripts
  const routes = Object.values(scripts)
    .filter((cmd) => cmd.startsWith('bun run cli/cloudlab.ts '))
    .map((cmd) => cmd.slice('bun run cli/cloudlab.ts '.length))
  expect(routes.sort()).toEqual(Object.keys(commands).sort())
  for (const command of Object.values(commands))
    if ('file' in command) expect(existsSync(resolve(root, command.file))).toBe(true)
    else expect(typeof command.handler).toBe('function')
})
test('Help is offline and invalid commands cannot fall through to a handler', () => {
  expect(run('backup').stdout).toContain('backup verify')
  expect(run('setup', 'guards', '--help').stdout).toContain('[--network]')
  expect(run('gitops', 'prepare', 'backup', '--help').stdout).toContain('--healthchecks-url-file')
  expect(run('gitops').stdout).toContain('Push to main')
  expect(run('gitops', 'configure', '--help').stdout).toContain('--storage')
  expect(run('gitops', 'configure').status).toBe(2)
  expect(run('gitops', 'configure', '--bootstrap', '--backup').status).toBe(2)
  expect(run('backup', 'verify', '--unknown').status).toBe(2)
  expect(run('check', '../backup').status).toBe(2)
  expect(run('infra', 'preview').status).toBe(1)
})
