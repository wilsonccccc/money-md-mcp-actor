# money-md-mcp-actor

**Live on Apify Store:** [https://apify.com/tuxpixel/money-md-mcp-actor](https://apify.com/tuxpixel/money-md-mcp-actor)

Zero-bloat **Form-Aware Web-to-Markdown & `llms.txt` Apify Actor + Native stdio MCP Server**.

Built in pure Node.js ESM (`fetch` + zero external runtime dependencies, no Playwright/Chromium container bloat) to solve two real-world AI agent pain points:

1. **Form State Loss (`modelcontextprotocol/servers#5922`):** Standard HTML-to-Markdown fetchers drop `<input value="...">`, `<textarea>`, `<select><option selected>`, and checkbox/radio states. `money-md-mcp-actor` preserves live/prefilled form values inline alongside clean Markdown and structured `formFields` JSON metadata (with automatic `[REDACTED]` masking for password values).
2. **`llmstxt.org` Docs Crawling with Hard Budget Caps:** Crawls documentation trees via `robots.txt`-respecting BFS to synthesize `llms.txt` and `llms-full.txt` in Apify Key-Value Store, strictly enforcing `effectiveMaxPages = min(maxPages, maxBudgetPages)` so runs never incur runaway bills.

---

## Apify Actor Usage & Pay-Per-Event (PPE) Pricing

### Input Parameters (`.actor/input_schema.json`)

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `startUrls` | `array` | *required* | Seed URLs (`[{ "url": "https://..." }]` or plain strings). |
| `maxPages` | `integer` | `25` | Maximum pages to extract. |
| `maxBudgetPages` | `integer` | `50` | Hard safety ceiling on billable pages (`min(maxPages, maxBudgetPages)`). |
| `maxDepth` | `integer` | `2` | Maximum BFS link depth (`0` = seed URLs only). |
| `sameOriginOnly` | `boolean` | `true` | Restrict crawl to the origin(s) of `startUrls`. |
| `includeHiddenForms` | `boolean` | `false` | Include `<input type="hidden">` values in Markdown & `formFields`. |
| `generateLlmsTxt` | `boolean` | `true` | Write `llms.txt` and `llms-full.txt` to Key-Value Store. |
| `respectRobotsTxt` | `boolean` | `true` | Honor origin `robots.txt` `Allow`/`Disallow` rules. |
| `siteTitle` | `string` | *(auto)* | Optional H1 title override for `llms.txt`. |
| `siteSummary` | `string` | *(auto)* | Optional summary blockquote override for `llms.txt`. |

### Outputs

- **Dataset (`storage/datasets/default/`):** One JSON record per crawled page (`url`, `title`, `description`, `depth`, `status`, `formFieldsCount`, `formFields`, `markdownBytes`, `linksCount`, `markdown`, `crawledAt`).
- **Key-Value Store (`storage/key_value_stores/default/`):**
  - `OUTPUT.json`: Crawl summary, `budget` telemetry, `ppeEvents`, and page index.
  - `llms.txt`: `llmstxt.org`-compliant Markdown index.
  - `llms-full.txt`: Complete concatenated Markdown + form state bundle.

### Pay-Per-Event Pricing (`.actor/pay_per_event.json`)

- `apify-actor-start`: `$0.005` flat startup fee per run.
- `page-extracted`: `$0.0025` per extracted HTML page, strictly bounded by `min(maxPages, maxBudgetPages)`.

---

## Native stdio MCP Server

Start the standalone MCP server over stdio:

```bash
npm run mcp
```

### Exposed Tools

1. `fetch_form_markdown` — Fetch a URL (or convert raw `html`) to form-aware Markdown + structured `formFields` metadata.
2. `generate_llms_txt` — Run a bounded `robots.txt`-aware BFS crawl to generate `llms.txt` and `llms-full.txt`.

### Client Configuration (Claude Desktop / Cursor / MCP Host)

```json
{
  "mcpServers": {
    "money-md-mcp-actor": {
      "command": "node",
      "args": ["src/mcp.mjs"]
    }
  }
}
```

---

## Local Run & Tests

```bash
# Run Actor locally with storage/key_value_stores/default/INPUT.json
npm start

# Run full unit & integration test suite (node:test)
npm test
```

## Support

If this Actor or MCP server saves your agents double-fetches or runaway crawl bills, you can support maintenance via [PayPal](https://paypal.me/purebloodknight).

## License

MIT
