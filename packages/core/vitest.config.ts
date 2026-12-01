import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // On GitHub, failures become annotations (readable via the public API, no login needed).
    reporters: process.env.GITHUB_ACTIONS ? ['default', 'github-actions'] : ['default'],
    // The million-id property test is CPU-bound; GitHub runners are slower than a workstation.
    testTimeout: 300_000,
  },
})
