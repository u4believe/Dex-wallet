/**
 * Smoke test: start the server over stdio as a real MCP client would,
 * then exercise every tool and one resource.
 *
 * node test/smoke.mjs
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let failures = 0;
const check = (label, condition, detail = '') => {
  if (condition) {
    console.log(`  ok   ${label}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

const transport = new StdioClientTransport({
  command: 'node',
  args: [join(root, 'src', 'server.mjs')],
});

const client = new Client({ name: 'smoke', version: '0.0.0' });
await client.connect(transport);

console.log('\nconnection');
check('server responded to initialize', true);

console.log('\ntools');
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
check(
  'three tools registered',
  names.length === 3,
  `got ${names.length}: ${names.join(', ')}`,
);
check('search_reserve_docs present', names.includes('search_reserve_docs'));
check('get_reserve_doc present', names.includes('get_reserve_doc'));
check('list_reserve_topics present', names.includes('list_reserve_topics'));

console.log('\nresources');
const { resources } = await client.listResources();
check('nine topics exposed as resources', resources.length === 9, `got ${resources.length}`);
check(
  'resource uris use the reserve-docs scheme',
  resources.every((r) => r.uri.startsWith('reserve-docs://')),
);

console.log('\nlist_reserve_topics');
const index = await client.callTool({ name: 'list_reserve_topics', arguments: {} });
const indexText = index.content[0].text;
check('index mentions opt-in-architecture', indexText.includes('opt-in-architecture'));
check('index mentions caveats', indexText.includes('caveats'));

console.log('\nget_reserve_doc');
const doc = await client.callTool({
  name: 'get_reserve_doc',
  arguments: { topic: 'liabilities-endpoint' },
});
const docText = doc.content[0].text;
check('returns the base-units rule', docText.includes('totalOwedBaseUnits'));
check('warns against decimals', docText.includes('WRONG'));

console.log('\nsearch_reserve_docs — the questions an agent will actually ask');

const cases = [
  ['how do I keep this optional', ['opt-in', 'optional']],
  ['what should the liabilities endpoint return', ['base units', 'baseunits', 'integer']],
  ['which chains support on-chain verification', ['Solana', 'verifier']],
  ['why is assetsTotal not proven', ['publisher claim', 'assetsTotal']],
  ['native addon build failure', ['node-gyp', 'native addon']],
  ['does this encrypt my data', ['encryption', 'attestation']],
  ['does primus send telemetry or usage reports', ['padolabs']],
  ['can I count ETH or TRX as assets', ['stablecoin']],
  ['init private key signer appId appSecret', ['signer', 'appsecret']],
];

for (const [query, expected] of cases) {
  const res = await client.callTool({
    name: 'search_reserve_docs',
    arguments: { query, limit: 3 },
  });
  const body = res.content[0].text.toLowerCase();
  const matched = expected.some((e) => body.includes(e.toLowerCase()));
  check(`"${query}"`, matched, matched ? '' : 'no expected term in top 3');
}

console.log('\nsearch — no match path');
const empty = await client.callTool({
  name: 'search_reserve_docs',
  arguments: { query: 'zzzqqq' },
});
check(
  'unmatched query lists topics instead of failing',
  empty.content[0].text.includes('Available topics'),
);

console.log('\nserver instructions');
const instructions = client.getInstructions() ?? '';
check('instructions keep the module opt-in', instructions.includes('opt-in'));
check('instructions carry the UNVERIFIED rule', instructions.includes('UNVERIFIED'));
check('instructions mention usage reports', instructions.includes('usage reports'));

console.log('\nread resource');
const read = await client.readResource({ uri: 'reserve-docs://overview' });
check('overview resource has the inversion table', read.contents[0].text.includes('Needs zkTLS?'));

await client.close();

console.log(
  failures === 0
    ? '\nAll checks passed.\n'
    : `\n${failures} check(s) failed.\n`,
);
process.exit(failures === 0 ? 0 : 1);
