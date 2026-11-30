import { NonceStalledError } from '@dex-wallet/core'

/**
 * Where relayer nonces come from. EVM is the only family that needs this: a
 * relayer's nonces are sequential per network, so concurrent senders must be
 * serialised. Implementations MUST serialise `withNonce` calls for the same key
 * — across processes, if several processes share a relayer (e.g. a Redis lock;
 * a reference implementation ships as a separate package so core stays DB-free).
 */
export interface NonceStore {
  /**
   * Run `fn` with the next nonce for `key`. If `fn` resolves, the nonce is
   * consumed; if it throws, the store must resync from chain next time.
   */
  withNonce<T>(key: string, chainPending: () => Promise<bigint>, fn: (nonce: bigint) => Promise<T>): Promise<T>
}

/**
 * The default: correct and database-free as long as exactly ONE process sends
 * for this relayer on this network. It asserts that loudly: if the chain's
 * pending nonce is ever ahead of ours, something else is sending, and we stop.
 */
export class InMemoryNonceStore implements NonceStore {
  readonly #next = new Map<string, bigint>()
  readonly #queues = new Map<string, Promise<unknown>>()

  withNonce<T>(key: string, chainPending: () => Promise<bigint>, fn: (nonce: bigint) => Promise<T>): Promise<T> {
    const prev = this.#queues.get(key) ?? Promise.resolve()
    const run = prev.then(async () => {
      const onChain = await chainPending()
      const local = this.#next.get(key)
      if (local !== undefined && onChain > local) {
        this.#next.delete(key)
        throw new NonceStalledError(
          `relayer nonce advanced outside this process (chain pending ${onChain}, expected ${local}). ` +
            'Run exactly one sweeper per relayer per network, or configure a shared NonceStore.',
        )
      }
      // Trust our own count when it is ahead: a load-balanced RPC's 'pending' view can lag our last send.
      const nonce = local ?? onChain
      try {
        const out = await fn(nonce)
        this.#next.set(key, nonce + 1n)
        return out
      } catch (e) {
        this.#next.delete(key) // resync from chain next time
        throw e
      }
    })
    this.#queues.set(key, run.catch(() => undefined))
    return run
  }
}
