import { expect, test } from 'bun:test'
import { verifyRestoredCloudlabSecrets } from './recovery.js'

const config = {
  'cloudlab:cloudflareToken': { secret: true, value: 'TEST-ONLY-CLOUDFLARE' },
  'cloudlab:hetznerToken': { secret: true, value: 'TEST-ONLY-HETZNER' },
}
const outputs = {
  boxRootPassword: 'TEST-ONLY-ROOT',
  writerPassword: 'TEST-ONLY-WRITER',
  readerPassword: 'TEST-ONLY-READER',
}

test('Encrypted recovery verifies the new provider token and all three Box credentials', () => {
  expect(verifyRestoredCloudlabSecrets(config, config, outputs, outputs)).toEqual({
    configSecretsVerified: 2,
    storageCredentialsVerified: true,
  })
  expect(() =>
    verifyRestoredCloudlabSecrets(
      config,
      {
        ...config,
        'cloudlab:hetznerToken': { secret: true, value: 'CORRUPTED' },
      },
      outputs,
      outputs,
    ),
  ).toThrow()
  expect(() =>
    verifyRestoredCloudlabSecrets(config, config, outputs, {
      ...outputs,
      readerPassword: 'CORRUPTED',
    }),
  ).toThrow()
  expect(() =>
    verifyRestoredCloudlabSecrets(
      config,
      config,
      {
        boxRootPassword: 'TEST-ONLY-ROOT',
      },
      outputs,
    ),
  ).toThrow()
})

test('Pre-storage recovery does not claim that absent Box credentials were restored', () => {
  expect(verifyRestoredCloudlabSecrets(config, config, {}, {}).storageCredentialsVerified).toBe(
    false,
  )
})
