import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  resolve: {
    alias: {
      '@dex-wallet/core': fileURLToPath(new URL('../core/src/index.ts', import.meta.url)),
      '@dex-wallet/jsonrpc': fileURLToPath(new URL('../jsonrpc/src/index.ts', import.meta.url)),
    },
  },
  test: { testTimeout: 30_000, hookTimeout: 60_000 },
})
