import { expect, test } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { ensureOciApiKeyLabel } from './oci-signing-key.js'

test('adds the OCI API-key label once without changing key permissions', () => {
  const directory = mkdtempSync(resolve(tmpdir(), 'cloudlab-oci-key-'))
  const keyFile = resolve(directory, 'operator.pem')
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  writeFileSync(keyFile, privateKey, { mode: 0o600 })

  try {
    ensureOciApiKeyLabel(keyFile, resolve(__dirname, '../..'))
    ensureOciApiKeyLabel(keyFile, resolve(__dirname, '../..'))

    expect(readFileSync(keyFile, 'utf8')).toBe(`${privateKey}OCI_API_KEY\n`)
    expect(statSync(keyFile).mode & 0o077).toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
