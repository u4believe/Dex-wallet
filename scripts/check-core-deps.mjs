// Enforces spec rule: `core` imports nothing that does I/O. Only @noble/* and @scure/*.
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('../packages/core/', import.meta.url).pathname
const ALLOWED = [/^@noble\/(hashes|curves)(\/|$)/, /^@scure\/(bip32|bip39|base)(\/|$)/, /^\./]

const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const bad = []
for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })) {
  if (!ALLOWED.some((r) => r.test(dep))) bad.push(`package.json dependency: ${dep}`)
}
const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f)
  return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []
})
const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)|\bimport\s*['"]([^'"]+)['"]/g
for (const file of walk(join(root, 'src'))) {
  const src = readFileSync(file, 'utf8')
  for (const m of src.matchAll(IMPORT)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? m[4]
    if (!ALLOWED.some((r) => r.test(spec))) bad.push(`${file.slice(root.length)} imports ${spec}`)
  }
  if (/\bfetch\s*\(|globalThis\.fetch|new\s+(XMLHttpRequest|WebSocket)\b|process\.env/.test(src)) bad.push(`${file.slice(root.length)} references a network/env global`)
}
// Reserve proofs are opt-in: no other package may depend on or import @dex-wallet/reserves or Primus.
const pkgsDir = new URL('../packages/', import.meta.url).pathname
const OPTIONAL = /^(@dex-wallet\/reserves|@primuslabs\/)/
for (const name of readdirSync(pkgsDir)) {
  if (name === 'reserves' || name === 'reserve-docs') continue
  const dir = join(pkgsDir, name)
  let p
  try { p = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) } catch { continue }
  for (const dep of Object.keys({ ...p.dependencies, ...p.peerDependencies, ...p.optionalDependencies })) {
    if (OPTIONAL.test(dep)) bad.push(`packages/${name}/package.json depends on ${dep} (reserve proofs must stay opt-in)`)
  }
  let files = []
  try { files = walk(join(dir, 'src')) } catch { continue }
  for (const file of files) {
    for (const m of readFileSync(file, 'utf8').matchAll(IMPORT)) {
      const spec = m[1] ?? m[2] ?? m[3] ?? m[4]
      if (OPTIONAL.test(spec)) bad.push(`${file.slice(pkgsDir.length)} imports ${spec} (reserve proofs must stay opt-in)`)
    }
  }
}

if (bad.length) {
  console.error('core dependency rule violated:\n  ' + bad.join('\n  '))
  process.exit(1)
}
console.log('core dependency rule OK')
