import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const src = (p: string) => fileURLToPath(new URL(p, import.meta.url))
export default defineConfig({
  resolve: {
    alias: {
      '@dex-wallet/core': src('../core/src/index.ts'),
      '@dex-wallet/jsonrpc': src('../jsonrpc/src/index.ts'),
      '@dex-wallet/chain-evm': src('../chain-evm/src/index.ts'),
      '@dex-wallet/sdk': src('../sdk/src/index.ts'),
    },
  },
  test: { testTimeout: 60_000, hookTimeout: 120_000 },
})
