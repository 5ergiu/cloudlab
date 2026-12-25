import { createPrivateKey } from 'node:crypto'
import { appendFileSync, lstatSync, readFileSync } from 'node:fs'
import { privateFile } from './runtime.js'

export function ensureOciApiKeyLabel(keyFile: string, repoRoot: string) {
  if (lstatSync(keyFile).isSymbolicLink()) {
    throw new Error('Refusing to modify a private-key symlink.')
  }
  const privatePath = privateFile(keyFile, repoRoot)
  const key = readFileSync(privatePath, 'utf8')
  const hasLabel = key.trimEnd().endsWith('OCI_API_KEY')
  const pem = hasLabel ? key.replace(/\r?\nOCI_API_KEY\s*$/, '') : key
  createPrivateKey(pem)
  if (hasLabel) return

  appendFileSync(privatePath, `${key.endsWith('\n') ? '' : '\n'}OCI_API_KEY\n`, { mode: 0o600 })
}
