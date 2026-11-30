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
const IMPORT = /(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g
for (const file of walk(join(root, 'src'))) {
  const src = readFileSync(file, 'utf8')
  for (const m of src.matchAll(IMPORT)) {
    const spec = m[1] ?? m[2] ?? m[3]
    if (!ALLOWED.some((r) => r.test(spec))) bad.push(`${file.slice(root.length)} imports ${spec}`)
  }
  if (/\bfetch\s*\(|globalThis\.fetch|new\s+(XMLHttpRequest|WebSocket)\b|process\.env/.test(src)) bad.push(`${file.slice(root.length)} references a network/env global`)
}
if (bad.length) {
  console.error('core dependency rule violated:\n  ' + bad.join('\n  '))
  process.exit(1)
}
console.log('core dependency rule OK')
