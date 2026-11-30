#!/usr/bin/env node
// Issuer cross-check (spec: "Before any asset is added, a human runs a cross-check script against the
// issuers' own published lists ... and records the date checked in the registry record").
//
// Fetches Circle's and Tether's OWN pages and checks every non-native registry asset's address appears
// there verbatim. Exit code 1 on any mismatch. It never edits the registry: a human reviews the report
// and records `source.checkedAt` by hand. Aggregators are never consulted.
//
//   node scripts/issuer-crosscheck.mjs            # human-readable report
//   node scripts/issuer-crosscheck.mjs --json     # machine-readable
import { Registry } from '../packages/core/dist/index.js'

const ISSUERS = {
  USDC: { name: 'Circle', url: 'https://developers.circle.com/stablecoins/usdc-contract-addresses' },
  USDT: { name: 'Tether', url: 'https://tether.to/en/supported-protocols' },
}
// Networks the registry deliberately leaves out until a human confirms them (spec special case 3).
const PENDING = [
  { id: 'base:USDT', issuer: 'USDT', networkWords: ['Base'] },
  { id: 'monad:USDC', issuer: 'USDC', networkWords: ['Monad'] },
]

const pages = {}
for (const [sym, iss] of Object.entries(ISSUERS)) {
  const r = await fetch(iss.url, { headers: { 'user-agent': 'dex-wallet-issuer-crosscheck' } })
  if (!r.ok) throw new Error(`${iss.name}: HTTP ${r.status} for ${iss.url}`)
  pages[sym] = await r.text()
}

/** How an address must appear on the issuer page: exact for base58, case-insensitive for 0x hex. */
function found(page, address) {
  const needle = address.includes('::') ? address.split('::')[0] : address // Sui coin type → package id
  if (/^0x[0-9a-fA-F]+$/.test(needle)) {
    const long = needle.toLowerCase()
    const short = '0x' + long.slice(2).replace(/^0+/, '')
    const lower = page.toLowerCase()
    return lower.includes(long) || lower.includes(short)
  }
  return page.includes(needle)
}

const registry = Registry.builtin()
const rows = []
for (const a of registry.assets()) {
  if (a.kind === 'native') continue
  const iss = ISSUERS[a.symbol]
  if (!iss) { rows.push({ id: a.id, status: 'NO-ISSUER-SOURCE', address: a.address }); continue }
  rows.push({
    id: a.id, address: a.address, issuer: iss.name, enabled: a.enabled, recordedCheck: a.source.checkedAt ?? null,
    status: found(pages[a.symbol], a.address) ? 'MATCH' : 'NOT-ON-ISSUER-PAGE',
  })
}

// For pending networks: list 0x-addresses the issuer page shows near the network's name, for a human to look at.
const pending = PENDING.map((p) => {
  const page = pages[p.issuer]
  const hits = []
  for (const w of p.networkWords) {
    let i = page.indexOf(w)
    while (i >= 0 && hits.length < 6) {
      const window = page.slice(i, i + 1500)
      for (const m of window.matchAll(/0x[0-9a-fA-F]{40}\b/g)) if (!hits.includes(m[0])) hits.push(m[0])
      i = page.indexOf(w, i + w.length)
    }
  }
  return { id: p.id, issuer: ISSUERS[p.issuer].name, mentioned: p.networkWords.some((w) => page.includes(w)), candidateAddressesNearby: hits }
})

const report = { checkedAt: new Date().toISOString().slice(0, 10), sources: Object.fromEntries(Object.entries(ISSUERS).map(([k, v]) => [k, v.url])), assets: rows, pending }
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2))
} else {
  console.log(`Issuer cross-check ${report.checkedAt}\n`)
  for (const r of rows) console.log(`${r.status.padEnd(20)} ${r.id.padEnd(16)} ${String(r.enabled ?? '').padEnd(6)} ${r.address}`)
  console.log('\nPending networks (NOT in the registry; human review required before adding):')
  for (const p of pending) console.log(`  ${p.id.padEnd(12)} ${p.issuer} page mentions network: ${p.mentioned}; nearby addresses: ${p.candidateAddressesNearby.join(', ') || 'none'}`)
}
process.exit(rows.some((r) => r.status !== 'MATCH') ? 1 : 0)
