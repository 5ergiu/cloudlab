import { lstatSync, mkdirSync, mkdtempSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { isWithin } from './runtime.js'

export function operationDirectory(prefix: string, repoRoot: string) {
  if (!/^[a-z-]+-$/.test(prefix)) throw new Error('Invalid operation directory prefix.')
  const base = resolve(homedir(), '.local/share/cloudlab-operations')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const metadata = lstatSync(base)
  if (
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    (metadata.mode & 0o077) !== 0 ||
    metadata.dev !== statSync(resolve(homedir(), '.config/cloudlab-example')).dev ||
    isWithin(realpathSync(base), realpathSync(repoRoot))
  )
    throw new Error('Operations require protected non-SMB local storage outside Git.')
  return mkdtempSync(resolve(base, prefix))
}
