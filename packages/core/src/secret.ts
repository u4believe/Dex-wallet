const REDACTED = '[redacted]'
const inspectSymbol = Symbol.for('nodejs.util.inspect.custom')

/**
 * A box around secret material. Every serialisation path (`toString`,
 * `toJSON`, Node `inspect`, template literals) yields `[redacted]`.
 * The only way to the value is `reveal`, which is greppable on purpose.
 */
export class Secret<T> {
  readonly #value: T

  constructor(value: T) {
    this.#value = value
    Object.freeze(this)
  }

  /** Hand the raw value to `fn`. Do not let it escape the callback. */
  reveal<R>(fn: (value: T) => R): R {
    return fn(this.#value)
  }

  toString(): string {
    return REDACTED
  }

  toJSON(): string {
    return REDACTED
  }

  [Symbol.toPrimitive](): string {
    return REDACTED
  }

  [inspectSymbol](): string {
    return REDACTED
  }
}

export const isSecret = (v: unknown): v is Secret<unknown> => v instanceof Secret
