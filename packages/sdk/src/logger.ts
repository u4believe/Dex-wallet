/**
 * Logging with a redaction ALLOWLIST (spec: "only named fields are logged —
 * rather than a denylist that a new field can slip past"). Anything not on the
 * list is dropped, including whole error objects: an error is reduced to its
 * code and message.
 */
export interface Logger {
  info(msg: string, fields: Record<string, string>): void
  warn(msg: string, fields: Record<string, string>): void
  error(msg: string, fields: Record<string, string>): void
}

export const LOG_FIELDS = Object.freeze([
  'type', 'networkId', 'assetId', 'userId', 'creditId', 'depositId', 'txHash', 'status', 'reason',
  'strategy', 'attempt', 'amount', 'spentLastHour', 'cap', 'gasBalance', 'address', 'code', 'message',
] as const)
const ALLOWED = new Set<string>(LOG_FIELDS)

const str = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'bigint' || typeof v === 'number' || typeof v === 'boolean') return String(v)
  if (typeof v === 'string') return v
  return undefined // objects never pass through
}

export function pickFields(src: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const k of ALLOWED) {
    const v = str(src[k])
    if (v !== undefined) out[k] = v
  }
  return out
}

export function redactingLogger(logger: Logger | undefined) {
  return {
    event(e: { type: string } & Record<string, unknown>): void {
      if (!logger) return
      const flat: Record<string, unknown> = { ...e }
      for (const nested of ['health', 'outcome']) {
        const n = e[nested]
        if (n && typeof n === 'object') Object.assign(flat, n)
      }
      const err = (e.outcome as { error?: { code?: unknown; message?: unknown } } | undefined)?.error ?? (e.error as { code?: unknown; message?: unknown } | undefined)
      if (err && typeof err === 'object') {
        flat.code = err.code
        flat.message = err.message
      }
      const fields = pickFields(flat)
      const level = e.type.endsWith('critical') || e.type === 'sweep.failed' || e.type === 'circuit.open' ? 'error' : e.type.endsWith('low') || e.type.endsWith('retry') || e.type === 'webhook.rejected' ? 'warn' : 'info'
      logger[level](e.type, fields)
    },
  }
}
