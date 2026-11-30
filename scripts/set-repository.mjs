#!/usr/bin/env node
// Stamp repository.url into every publishable package. npm provenance requires it to match the GitHub repo.
//   node scripts/set-repository.mjs https://github.com/<org>/<repo>
import { readFileSync, writeFileSync, readdirSync } from 'node:fs'
const url = process.argv[2]
if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(url ?? '')) { console.error('usage: set-repository.mjs https://github.com/<org>/<repo>'); process.exit(2) }
for (const d of readdirSync(new URL('../packages/', import.meta.url))) {
  const f = new URL(`../packages/${d}/package.json`, import.meta.url)
  const j = JSON.parse(readFileSync(f, 'utf8'))
  if (j.private) continue
  j.repository = { type: 'git', url: `git+${url}.git`, directory: `packages/${d}` }
  writeFileSync(f, JSON.stringify(j, null, 2) + '\n')
  console.log(`${j.name} → ${url}`)
}
