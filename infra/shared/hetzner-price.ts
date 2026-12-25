import { spawnSync } from 'node:child_process'
import { z } from 'zod'
import { QualificationError } from './safety.js'
import { decimal4, decimal4Units, type EnabledStorage } from './settings.js'

const price = z.object({ net: decimal4, gross: decimal4 })
const boxType = z.object({
  name: z.literal('bx11'),
  size: z.literal(1099511627776),
  deprecation: z.null(),
  prices: z.array(
    z.object({
      location: z.enum(['fsn1', 'hel1']),
      price_monthly: price,
      setup_fee: price,
    }),
  ),
})

export function validateBoxPrice(
  value: unknown,
  storage: Pick<EnabledStorage, 'location' | 'maxMonthlyGrossEur'>,
) {
  const parsed = boxType.parse(value)
  const quote = parsed.prices.find((entry) => entry.location === storage.location)
  if (!quote) throw new QualificationError(['BX11 has no quote for the selected location.'])
  if (
    decimal4Units(quote.price_monthly.gross) === 0n ||
    decimal4Units(quote.price_monthly.gross) < decimal4Units(quote.price_monthly.net) ||
    decimal4Units(quote.price_monthly.gross) > decimal4Units(storage.maxMonthlyGrossEur) ||
    decimal4Units(quote.setup_fee.gross) !== 0n ||
    decimal4Units(quote.setup_fee.net) !== 0n
  ) {
    throw new QualificationError([
      'Current BX11 gross monthly/setup pricing exceeds the separately approved envelope.',
    ])
  }
  return { type: parsed.name, monthlyGross: quote.price_monthly.gross }
}

export function checkBoxPrice(
  token: string,
  storage: Pick<EnabledStorage, 'location' | 'maxMonthlyGrossEur'>,
) {
  const result = spawnSync('hcloud', ['storage-box-type', 'describe', 'bx11', '-o', 'json'], {
    env: { ...process.env, HCLOUD_TOKEN: token },
    encoding: 'utf8',
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  })
  if (result.error || result.status !== 0) {
    throw new QualificationError([
      'Authenticated read-only BX11 price lookup failed; storage creation is blocked.',
    ])
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new QualificationError(['Hetzner price lookup did not return valid JSON.'])
    throw error
  }
  return validateBoxPrice(parsed, storage)
}
