import { z } from 'zod'

const configSchema = z.record(
  z.string(),
  z.object({ secret: z.boolean().optional(), value: z.string().optional() }),
)
const outputsSchema = z.record(z.string(), z.unknown())
const storageKeys = ['boxRootPassword', 'writerPassword', 'readerPassword'] as const

export function verifyRestoredCloudlabSecrets(
  sourceConfigValue: unknown,
  restoredConfigValue: unknown,
  sourceOutputsValue: unknown,
  restoredOutputsValue: unknown,
) {
  const sourceConfig = configSchema.parse(sourceConfigValue)
  const restoredConfig = configSchema.parse(restoredConfigValue)
  for (const key of ['cloudlab:cloudflareToken', 'cloudlab:hetznerToken']) {
    if ((key in sourceConfig || key === 'cloudlab:cloudflareToken') && !sourceConfig[key]?.secret) {
      throw new Error(
        'Provisioning credentials must be present as encrypted configuration secrets.',
      )
    }
  }
  const secrets = Object.entries(sourceConfig).filter(([, entry]) => entry.secret)
  for (const [key, entry] of secrets) {
    if (!entry.value || !restoredConfig[key]?.secret || restoredConfig[key].value !== entry.value) {
      throw new Error('Restored encrypted configuration secret differs from its source.')
    }
  }
  const sourceOutputs = outputsSchema.parse(sourceOutputsValue)
  const restoredOutputs = outputsSchema.parse(restoredOutputsValue)
  const storagePresent = storageKeys.some((key) => key in sourceOutputs)
  if (storagePresent) {
    for (const key of storageKeys) {
      if (
        typeof sourceOutputs[key] !== 'string' ||
        !sourceOutputs[key] ||
        restoredOutputs[key] !== sourceOutputs[key]
      ) {
        throw new Error('Restored Box root/writer/reader credentials differ or are incomplete.')
      }
    }
  }
  return { configSecretsVerified: secrets.length, storageCredentialsVerified: storagePresent }
}
