import { expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { z } from 'zod'

test('Helm in the validation environment matches the checksummed release', () => {
  const { version, archives } = z
    .object({
      version: z.string().regex(/^\d+\.\d+\.\d+$/),
      archives: z.record(z.string(), z.string().regex(/^sha256-[A-Za-z0-9+/]{43}=$/)),
    })
    .parse(JSON.parse(readFileSync(resolve(__dirname, '../tools/helm.json'), 'utf8')))
  const platforms = ['darwin-arm64', 'linux-amd64', 'linux-arm64']
  expect(Object.keys(archives).sort()).toEqual(
    platforms.map((platform) => `helm-v${version}-${platform}.tar.gz`),
  )
  const result = spawnSync('helm', ['version', '--short'], { encoding: 'utf8', timeout: 10000 })
  expect(result.status).toBe(0)
  expect(result.stdout.trim().split('+')[0]).toBe(`v${version}`)
})

test('Bun execution, TypeScript definitions, and CI follow packageManager', () => {
  const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8'))
  expect(pkg.packageManager).toBe(`bun@${Bun.version}`)
  expect(pkg.devDependencies['@types/bun']).toBe(Bun.version)
  const workflow = readFileSync(resolve(__dirname, '../.github/workflows/validate.yml'), 'utf8')
  expect(workflow).toContain('bun-version-file: package.json')
})

test('Renovate can recheck updated Bun manifests for pending releases', () => {
  const result = spawnSync(
    'node',
    [
      '--input-type=module',
      '--eval',
      `import { extractPackageFile } from './node_modules/renovate/dist/modules/manager/index.js'
       const content = JSON.stringify({ devDependencies: { typescript: '7.0.2' } })
       const updated = await extractPackageFile('bun', content, 'packages/example/package.json', {})
       console.log(JSON.stringify(updated?.deps.map(({ depName, currentValue }) => [depName, currentValue])))`,
    ],
    { cwd: resolve(__dirname, '..'), encoding: 'utf8', timeout: 30000 },
  )
  expect(result.status).toBe(0)
  expect(result.stdout.trim()).toBe('[["typescript","7.0.2"]]')
}, 35000)

test('Renovate separates image tags from package names and ignores rollback records', () => {
  const read = (file: string) => readFileSync(resolve(__dirname, '..', file), 'utf8')
  const { customManagers } = JSON.parse(read('renovate.json'))
  const pattern = customManagers.find(
    (manager: { datasourceTemplate?: string }) => manager.datasourceTemplate === 'docker',
  ).matchStrings[0]
  for (const file of [
    'kubernetes/gitops/media-images.json',
    'kubernetes/ingress/qualification.json',
  ]) {
    const source = read(file)
    const manifest = JSON.parse(source)
    const entries: { image?: string }[] = manifest.image ? [manifest] : Object.values(manifest)
    const expected = entries.flatMap((entry) => (entry.image ? [entry.image] : []))
    const matches = Array.from(source.matchAll(new RegExp(pattern, 'g')), ({ groups }) => {
      expect(groups?.depName).not.toContain(':')
      const tag = groups?.currentValue ? `:${groups.currentValue}` : ''
      return `${groups?.depName}${tag}@${groups?.currentDigest}`
    })
    expect(matches).toEqual(expected)
  }
})
