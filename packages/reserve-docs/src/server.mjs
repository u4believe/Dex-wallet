#!/usr/bin/env node
/**
 * MCP docs server for @dex-wallet/reserves, the dex-wallet SDK's optional
 * reserve-proof module.
 *
 * Serves documentation to coding agents over stdio. Read-only: it exposes no
 * wallet operations, holds no keys, makes no network calls, and cannot touch
 * funds. Its entire job is answering "how do I integrate reserve proofs".
 *
 * Run:  node src/server.mjs     (or: npx -y @dex-wallet/reserve-docs)
 * No build step.
 */
import { readFileSync } from 'node:fs'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { loadTopics, search } from './content.mjs';

const topics = loadTopics();
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const server = new McpServer(
  { name: 'dex-wallet-reserve-docs', version },
  {
    instructions:
      'Documentation for @dex-wallet/reserves, the dex-wallet SDK\'s OPTIONAL ' +
      'reserve-proof module (Primus zkTLS treasury proof-of-reserves).\n\n' +
      'Call search_reserve_docs first for any question about integrating, ' +
      'configuring or deploying reserve proofs. Call list_reserve_topics to ' +
      'see what is covered.\n\n' +
      'Carry these into any answer you give from these docs:\n' +
      '1. The module is opt-in. Never suggest changes that make the core ' +
      'wallet SDK depend on it, import it, or gate wallet behaviour on it.\n' +
      '2. The Primus calls have not been run against a live attestor. Where a ' +
      'doc says UNVERIFIED, repeat that caveat rather than presenting the ' +
      'behaviour as confirmed, and recommend the small mainnet trial in the ' +
      'checklist (the wallet SDK is mainnet-only; there is no testnet path).\n' +
      '3. Only stablecoins count as assets, and the on-chain registry is not ' +
      'shipped. Do not suggest counting ETH/TRX or deploying a registry ' +
      'contract from this package.\n' +
      '4. Primus sends usage reports on mainnet chains (see caveats). Mention ' +
      'it when recommending the module.',
  },
);

const topicIds = [...topics.keys()].sort();

// ---------------------------------------------------------------------------
// Resources — one per topic, for clients that enumerate them.
// ---------------------------------------------------------------------------

for (const [id, topic] of topics) {
  server.registerResource(
    id,
    `reserve-docs://${id}`,
    {
      title: topic.title,
      description: topic.summary,
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: topic.body }],
    }),
  );
}

// ---------------------------------------------------------------------------
// Tools — the path most agent clients actually use.
// ---------------------------------------------------------------------------

const text = (s) => ({ content: [{ type: 'text', text: s }] });

server.registerTool(
  'list_reserve_topics',
  {
    title: 'List reserve-proof doc topics',
    description:
      'Index of every documentation topic for the optional reserve-proof ' +
      'module, with a one-line summary of each. Use this to orient before ' +
      'fetching a specific topic.',
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async () =>
    text(
      [...topics.values()]
        .map((t) => `- **${t.id}** — ${t.title}\n  ${t.summary}`)
        .join('\n'),
    ),
);

server.registerTool(
  'get_reserve_doc',
  {
    title: 'Get a reserve-proof doc topic',
    description:
      'Fetch the full markdown of one documentation topic by id. Topic ids: ' +
      topicIds.join(', ') + '.',
    inputSchema: {
      topic: z
        .enum(/** @type {[string, ...string[]]} */ (topicIds))
        .describe('Topic id, as returned by list_reserve_topics'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ topic }) => {
    const found = topics.get(topic);
    if (!found) {
      return text(`Unknown topic "${topic}". Available: ${topicIds.join(', ')}`);
    }
    return text(found.body);
  },
);

server.registerTool(
  'search_reserve_docs',
  {
    title: 'Search the reserve-proof docs',
    description:
      'Keyword search across the reserve-proof documentation. Returns the ' +
      'most relevant sections with their topic and heading. Start here for ' +
      'questions like "how do I keep this optional", "what should the ' +
      'liabilities endpoint return", "which chains support on-chain ' +
      'verification", or "why is assetsTotal not proven".',
    inputSchema: {
      query: z.string().min(2).describe('Keywords or a natural-language question'),
      limit: z.number().int().min(1).max(10).optional()
        .describe('Max sections to return (default 5)'),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  async ({ query, limit }) => {
    const hits = search(topics, query, limit ?? 5);
    if (hits.length === 0) {
      return text(
        `No matches for "${query}".\n\nAvailable topics: ${topicIds.join(', ')}\n` +
          'Try list_reserve_topics, or get_reserve_doc with one of the ids above.',
      );
    }
    return text(
      hits
        .map(
          (h) =>
            `### ${h.topicTitle} → ${h.heading}\n` +
            `_topic id: \`${h.topicId}\`_\n\n${h.text}`,
        )
        .join('\n\n---\n\n'),
    );
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
