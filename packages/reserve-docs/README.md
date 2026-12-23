# @dex-wallet/reserve-docs

An MCP server that gives coding agents the documentation for [`@dex-wallet/reserves`](https://www.npmjs.com/package/@dex-wallet/reserves), the dex-wallet SDK's optional reserve-proof module, so a developer's AI assistant answers integration questions from the real docs instead of guessing.

**Read-only.** No wallet operations, no keys, no network calls, no funds.

## Add it to your agent

Claude Code:

```bash
claude mcp add reserve-docs -- npx -y @dex-wallet/reserve-docs
```

Claude Desktop, Cursor or any `mcpServers` config:

```json
{
  "mcpServers": {
    "reserve-docs": { "command": "npx", "args": ["-y", "@dex-wallet/reserve-docs"] }
  }
}
```

## What it exposes

| Tool | Purpose |
|---|---|
| `search_reserve_docs` | Keyword search returning the most relevant sections. The entry point for most questions. |
| `get_reserve_doc` | Full markdown of one topic by id. |
| `list_reserve_topics` | Index with one-line summaries. |

Each topic is also a resource at `reserve-docs://<topic>`: `overview`, `install`, `integration`, `opt-in-architecture`, `liabilities-endpoint`, `onchain-registry`, `api-reference`, `caveats`, `checklist`.

The server's instructions tell every connecting agent to keep the module opt-in, to repeat the UNVERIFIED caveat where a doc carries it, to count only stablecoins, and to mention that Primus sends usage reports.

## Editing the docs

Edit the markdown in `docs/`. Topics are discovered at startup: the `# H1` is the title and the first `>` line is the summary. Adding a file adds a topic, a resource and a `get_reserve_doc` option.

## Tests

```bash
npm test
```

Connects a real MCP client over stdio and checks every tool, a resource read, the no-match path, the server instructions and nine realistic agent questions.
