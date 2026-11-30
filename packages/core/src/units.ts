/** The only place amounts become strings. bigint base units everywhere else. */
export function formatUnits(amount: bigint, decimals: number): string {
  if (typeof amount !== 'bigint') throw new TypeError('amount must be a bigint')
  const neg = amount < 0n
  const abs = neg ? -amount : amount
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  return (neg ? '-' : '') + whole.toString() + (frac ? '.' + frac : '')
}

export function parseUnits(value: string, decimals: number): bigint {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(value.trim())
  if (!m) throw new TypeError('not a decimal number')
  const frac = m[3] ?? ''
  if (frac.length > decimals) throw new RangeError(`more than ${decimals} fractional digits`)
  const v = BigInt(m[2]! + frac.padEnd(decimals, '0'))
  return m[1] ? -v : v
}
