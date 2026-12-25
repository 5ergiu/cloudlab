import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type { ProviderArgs } from '@pulumi/oci'
import { assertQualified, QualificationError } from './safety.js'
import type { Settings } from './settings.js'

export function isWithin(path: string, root: string): boolean {
  const difference = relative(root, path)
  return (
    difference === '' ||
    (!isAbsolute(difference) && difference !== '..' && !difference.startsWith(`..${sep}`))
  )
}

export function privateFile(path: string, repoRoot: string): string {
  if (!isAbsolute(path)) throw new QualificationError(['Private-file paths must be absolute.'])
  const canonical = realpathSync(path)
  const stat = statSync(canonical)
  if (!stat.isFile() || (stat.mode & 0o077) !== 0 || isWithin(canonical, realpathSync(repoRoot))) {
    throw new QualificationError(['Private material must be a protected regular file outside Git.'])
  }
  return canonical
}

export function verifyRuntime(
  settings: Settings,
  role: 'guardrails' | 'cloudlab',
  repoRoot: string,
) {
  assertQualified(settings, role)
  const { file, sha256 } = settings.evidence
  if (!file || !sha256) throw new QualificationError(['Evidence is missing.'])
  const evidence = privateFile(file, repoRoot)
  if (createHash('sha256').update(readFileSync(evidence)).digest('hex') !== sha256) {
    throw new QualificationError(['Evidence content differs from its reviewed checksum.'])
  }
  verifyPulumiCloudBackend(repoRoot)
}

export function verifyPulumiCloudBackend(repoRoot: string) {
  const backend = process.env.PULUMI_BACKEND_URL
  if (backend && backend !== 'https://api.pulumi.com') {
    throw new QualificationError([
      'Pulumi must use the Pulumi Cloud backend; local and object-storage backends are not allowed.',
    ])
  }
  const passphraseFile = process.env.PULUMI_CONFIG_PASSPHRASE_FILE
  if (passphraseFile) {
    privateFile(passphraseFile, repoRoot)
  } else if (!process.env.PULUMI_CONFIG_PASSPHRASE) {
    throw new QualificationError([
      'Provide an independently recoverable Pulumi passphrase without logging it.',
    ])
  }
}

export function ociProviderArgs(
  settings: Settings,
  role: 'guardrails' | 'cloudlab',
  repoRoot: string,
): ProviderArgs {
  const configPath = resolve(homedir(), '.oci/config')
  for (const variable of ['OCI_CONFIG_FILE', 'OCI_CLI_CONFIG_FILE']) {
    if (process.env[variable] && resolve(process.env[variable]) !== configPath) {
      throw new QualificationError([
        'Custom OCI config-file behavior is unverified; use named profiles in ~/.oci/config.',
      ])
    }
  }
  const profile = role === 'guardrails' ? settings.oci.adminProfile : settings.oci.operatorProfile
  const selected = readOciProfiles(configPath).get(profile)
  if (!selected)
    throw new QualificationError([
      "The selected OCI profile does not exist in the provider's standard config file.",
    ])
  const values = selected
  if (values.get('tenancy') !== settings.oci.tenancyOcid) {
    throw new QualificationError(['OCI profile tenancy differs from the audited tenancy.'])
  }
  const keyFile = values.get('key_file')
  if (!keyFile) throw new QualificationError(['OCI profile has no signing-key path.'])
  const expand = (path: string) =>
    path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path
  const privateKeyPath = privateFile(expand(keyFile), repoRoot)
  const common: ProviderArgs = {
    auth: role === 'guardrails' ? settings.oci.adminAuth : settings.oci.operatorAuth,
    region: settings.oci.region,
    configFileProfile: profile,
    disableAutoRetries: true,
  }
  if (common.auth === 'SecurityToken') {
    const tokenFile = values.get('security_token_file')
    if (!tokenFile)
      throw new QualificationError(['OCI security-token profile has no token-file path.'])
    privateFile(expand(tokenFile), repoRoot)
    return common
  }
  const userOcid = values.get('user')
  const fingerprint = values.get('fingerprint')
  if (!userOcid || !fingerprint)
    throw new QualificationError(['OCI API-key profile lacks public user/fingerprint metadata.'])
  return {
    ...common,
    tenancyOcid: settings.oci.tenancyOcid,
    userOcid,
    fingerprint,
    privateKeyPath,
  }
}

export function readOciProfiles(configPath: string) {
  const sections = new Map<string, Map<string, string>>()
  let current: Map<string, string> | undefined
  for (const line of readFileSync(configPath, 'utf8').split(/\r?\n/)) {
    const section = line.match(/^\s*\[([^\]]+)\]\s*$/)?.[1]
    if (section) {
      current = new Map()
      sections.set(section, current)
    } else {
      const entry = line.match(
        /^\s*(tenancy|user|fingerprint|key_file|security_token_file)\s*=\s*(.*?)\s*$/,
      )
      if (current && entry?.[1] && entry[2]) current.set(entry[1], entry[2])
    }
  }
  return sections
}
