import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { createEvidenceRecorder } from './evidence.js'

test('diagnostics stay private and only successful command output becomes review evidence', () => {
  const cwd = mkdtempSync(resolve(tmpdir(), 'cloudlab-evidence-'))
  try {
    const directory = resolve(cwd, 'review')
    const { run, sources } = createEvidenceRecorder({ directory, operation: 'Test', cwd })
    const output = run('cat', 'success', [], 'example\n')
    expect(output).toBe('example\n')
    const file = resolve(directory, 'success.stdout')
    expect(statSync(directory).mode & 0o777).toBe(0o700)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(() => run('cat', '../escape', [])).toThrow('path-safe')
    expect(() => run('cat', 'success', [], 'replacement')).toThrow('unique')
    expect(readFileSync(file, 'utf8')).toBe(output)
    expect(() => run('sh', 'failure', ['-c', 'echo diagnostic >&2; exit 1'])).toThrow(
      /^Test failure failed\. Private diagnostics retained\.$/,
    )
    const errorFile = resolve(directory, 'failure.stderr')
    expect(readFileSync(errorFile, 'utf8')).toBe('diagnostic\n')
    expect(statSync(errorFile).mode & 0o777).toBe(0o600)
    expect(sources).toEqual([{ file, sha256: createHash('sha256').update(output).digest('hex') }])
  } finally {
    rmSync(cwd, { force: true, recursive: true })
  }
})
