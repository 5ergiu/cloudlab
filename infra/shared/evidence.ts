import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

interface EvidenceOptions {
  directory: string
  operation: string
  cwd: string
  pulumiCwd?: string
  maxBuffer?: number
  timeout?: number
}

// Only for commands whose output belongs in the private review bundle.
// Credential extraction and secret writes must never use this recorder.
export function createEvidenceRecorder(options: EvidenceOptions) {
  const { directory, operation, cwd, pulumiCwd = cwd } = options
  mkdirSync(directory, { mode: 0o700 })
  const sources: Array<{ file: string; sha256: string }> = []
  const labels = new Set<string>()

  function run(
    command: string,
    name: string,
    args: string[],
    input?: string,
    timeout = options.timeout ?? 60000,
  ) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) || labels.has(name)) {
      throw new Error('Each evidence file needs a unique, path-safe label.')
    }
    labels.add(name)
    const result = spawnSync(command, args, {
      cwd: command === 'pulumi' ? pulumiCwd : cwd,
      env: { ...process.env, SUPPRESS_LABEL_WARNING: 'True' },
      encoding: 'utf8',
      input,
      timeout,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
    })
    const file = resolve(directory, `${name}.stdout`)
    const output = result.stdout ?? ''
    const privateOutput = { mode: 0o600, flag: 'wx' }
    writeFileSync(file, output, privateOutput)
    writeFileSync(resolve(directory, `${name}.stderr`), result.stderr ?? '', privateOutput)
    if (result.error || result.status !== 0) {
      throw new Error(`${operation} ${name} failed. Private diagnostics retained.`)
    }
    sources.push({ file, sha256: createHash('sha256').update(output).digest('hex') })
    return output
  }
  return { run, sources }
}
