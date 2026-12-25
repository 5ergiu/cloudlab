import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import { privateFile } from './runtime.js'
import { kubernetesVersion } from './safety.js'

// Returns the newest ARM image for the pinned version from a fresh private catalog review.
export function reviewedWorkerImage(selection: string, region: string, root: string) {
  const review = z
    .object({
      reviewedAt: z.iso.datetime({ offset: true }),
      region: z.string(),
      version: z.literal(kubernetesVersion),
      sourceName: z.string(),
      imageId: z.string().min(1),
      catalogFile: z.string(),
      catalogSha256: z.hash('sha256'),
    })
    .parse(JSON.parse(readFileSync(privateFile(selection, root), 'utf8')))
  const age = Date.now() - Date.parse(review.reviewedAt)
  const catalog = readFileSync(privateFile(review.catalogFile, root))
  if (
    age < 0 ||
    age > 60 * 60_000 ||
    review.region !== region ||
    createHash('sha256').update(catalog).digest('hex') !== review.catalogSha256
  )
    throw new Error('The worker image catalog review is stale or does not match the target region.')
  const sources = z
    .object({
      data: z.object({
        sources: z.array(
          z.object({
            'source-name': z.string(),
            'source-type': z.string(),
            'image-id': z.string(),
          }),
        ),
      }),
    })
    .parse(JSON.parse(catalog.toString('utf8')))
    .data.sources.filter(
      (source) =>
        source['source-type'] === 'IMAGE' &&
        /^Oracle-Linux-9\.8-aarch64-\d{4}\.\d{2}\.\d{2}-\d+-OKE-1\.37\.1-\d+$/.test(
          source['source-name'],
        ),
    )
    .sort((left, right) => right['source-name'].localeCompare(left['source-name']))
  if (
    !sources[0] ||
    sources[0]['source-name'] !== review.sourceName ||
    sources[0]['image-id'] !== review.imageId
  )
    throw new Error('The selected worker image does not match the latest reviewed catalog entry.')
  return review.imageId
}
