#!/usr/bin/env node
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import { htmlToMarkdown } from './html-to-md.mjs';
import { crawlSite } from './crawler.mjs';

export const SERVER_INFO = {
  name: 'money-md-mcp-actor',
  version: '1.0.0',
};

export const PROTOCOL_VERSION = '2024-11-05';

const MCP_MAX_BUDGET_PAGES = 100;

export const TOOLS = [
  {
    name: 'fetch_form_markdown',
    description:
      'Fetch a web page (or convert raw HTML) to clean Markdown while preserving prefilled <input value>, <textarea>, and <option selected> form state (solves modelcontextprotocol/servers#5922).',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'HTTP(S) URL to fetch and convert to form-aware Markdown.',
        },
        html: {
          type: 'string',
          description: 'Optional raw HTML string to convert directly without making an HTTP request.',
        },
        baseUrl: {
          type: 'string',
          description: 'Optional base URL for resolving relative links when converting raw html.',
        },
        includeHidden: {
          type: 'boolean',
          description: 'Include <input type="hidden"> fields in output.',
          default: false,
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 60000,
          description: 'Fetch timeout in milliseconds (default 15000).',
        },
      },
    },
  },
  {
    name: 'generate_llms_txt',
    description:
      'Crawl documentation or site pages via BFS (respecting robots.txt and hard page budget caps) to generate llmstxt.org-compliant llms.txt and llms-full.txt with form-aware Markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Single seed HTTP(S) URL to crawl.',
        },
        startUrls: {
          type: 'array',
          description: 'List of seed URLs (strings or { url } objects).',
        },
        maxPages: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 15,
          description: 'Maximum pages to extract.',
        },
        maxBudgetPages: {
          type: 'integer',
          minimum: 1,
          maximum: 100,
          default: 25,
          description: 'Hard safety ceiling on extracted pages (capped at 100 in MCP mode).',
        },
        maxDepth: {
          type: 'integer',
          minimum: 0,
          maximum: 5,
          default: 2,
          description: 'Maximum BFS link depth.',
        },
        sameOriginOnly: {
          type: 'boolean',
          default: true,
          description: 'Restrict crawl to seed origins.',
        },
        includeHiddenForms: {
          type: 'boolean',
          default: false,
          description: 'Include hidden input values.',
        },
        respectRobotsTxt: {
          type: 'boolean',
          default: true,
          description: 'Check and honor robots.txt directives.',
        },
        siteTitle: {
          type: 'string',
          description: 'Optional H1 title override for llms.txt.',
        },
        siteSummary: {
          type: 'string',
          description: 'Optional summary override for llms.txt.',
        },
        includeFullText: {
          type: 'boolean',
          default: true,
          description: 'Include llms-full.txt bundle in tool response.',
        },
      },
    },
  },
];

function toolError(id, message) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: true,
      content: [{ type: 'text', text: message }],
    },
  };
}

function toolSuccess(id, payload) {
  return {
    jsonrpc: '2.0',
    id,
    result: {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    },
  };
}

/**
 * Handle a single MCP JSON-RPC 2.0 request.
 * @param {object} msg
 * @param {{ fetchImpl?: typeof fetch }} [ctx]
 */
export async function handleRpcMessage(msg, ctx = {}) {
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;

  if (!msg || typeof msg !== 'object') {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    };
  }

  if (msg.id === undefined || msg.id === null) {
    return null;
  }

  if (msg.method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      },
    };
  }

  if (msg.method === 'ping') {
    return { jsonrpc: '2.0', id: msg.id, result: {} };
  }

  if (msg.method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: { tools: TOOLS },
    };
  }

  if (msg.method === 'tools/call') {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};

    if (name === 'fetch_form_markdown') {
      if (typeof args.html === 'string') {
        const extracted = htmlToMarkdown(args.html, {
          baseUrl: args.baseUrl || args.url,
          includeHidden: args.includeHidden === true,
          includeFormsMetadata: true,
        });
        if (!extracted.ok) return toolError(msg.id, extracted.error);
        return toolSuccess(msg.id, {
          url: args.url || args.baseUrl || null,
          title: extracted.title,
          description: extracted.description,
          formFieldsCount: extracted.stats.formFieldsCount,
          formFields: extracted.formFields,
          linksCount: extracted.stats.linksCount,
          markdown: extracted.markdown,
        });
      }

      if (typeof args.url !== 'string' || !args.url.trim()) {
        return toolError(msg.id, 'Either "url" or "html" must be provided.');
      }

      let parsed;
      try {
        parsed = new URL(args.url.trim());
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          return toolError(msg.id, 'Only http and https URLs are supported.');
        }
      } catch {
        return toolError(msg.id, `Invalid URL: ${args.url}`);
      }

      const timeoutMs = Math.max(1000, Math.min(60000, Math.floor(Number(args.timeoutMs ?? 15000))));
      try {
        const res = await fetchImpl(parsed.toString(), {
          headers: {
            'User-Agent': 'money-md-mcp-actor/1.0 (+https://github.com/mheci/money-md-mcp-actor)',
            Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          return toolError(msg.id, `HTTP ${res.status} fetching ${parsed.toString()}`);
        }
        const html = await res.text();
        const extracted = htmlToMarkdown(html, {
          baseUrl: res.url || parsed.toString(),
          includeHidden: args.includeHidden === true,
          includeFormsMetadata: true,
        });
        if (!extracted.ok) return toolError(msg.id, extracted.error);

        return toolSuccess(msg.id, {
          url: res.url || parsed.toString(),
          status: res.status,
          title: extracted.title,
          description: extracted.description,
          formFieldsCount: extracted.stats.formFieldsCount,
          formFields: extracted.formFields,
          linksCount: extracted.stats.linksCount,
          markdown: extracted.markdown,
        });
      } catch (err) {
        return toolError(msg.id, `Fetch error: ${err.message}`);
      }
    }

    if (name === 'generate_llms_txt') {
      const startUrls = Array.isArray(args.startUrls) && args.startUrls.length > 0
        ? args.startUrls
        : args.url
        ? [args.url]
        : [];

      if (startUrls.length === 0) {
        return toolError(msg.id, 'Provide "url" or non-empty "startUrls".');
      }

      const maxBudgetPages = Math.max(
        1,
        Math.min(MCP_MAX_BUDGET_PAGES, Math.floor(Number(args.maxBudgetPages ?? 25)))
      );
      const maxPages = Math.max(
        1,
        Math.min(maxBudgetPages, Math.floor(Number(args.maxPages ?? 15)))
      );

      const crawl = await crawlSite(
        {
          startUrls,
          maxPages,
          maxBudgetPages,
          maxDepth: args.maxDepth ?? 2,
          sameOriginOnly: args.sameOriginOnly !== false,
          includeHiddenForms: args.includeHiddenForms === true,
          respectRobotsTxt: args.respectRobotsTxt !== false,
          generateLlmsTxt: true,
          siteTitle: args.siteTitle,
          siteSummary: args.siteSummary,
        },
        { fetchImpl }
      );

      if (!crawl.ok) {
        return toolError(msg.id, crawl.error);
      }

      const payload = {
        budget: crawl.budget,
        llmsTxt: crawl.llmsTxt,
        pages: crawl.pages.map((p) => ({
          url: p.url,
          title: p.title,
          description: p.description,
          depth: p.depth,
          formFieldsCount: p.formFieldsCount,
        })),
        skipped: crawl.skipped,
      };
      if (args.includeFullText !== false) {
        payload.llmsFullTxt = crawl.llmsFullTxt;
      }

      return toolSuccess(msg.id, payload);
    }

    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: -32602, message: `Unknown tool: ${name}` },
    };
  }

  return {
    jsonrpc: '2.0',
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  };
}

export function startStdioServer() {
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleRpcMessage(msg);
      if (reply !== null) {
        process.stdout.write(JSON.stringify(reply) + '\n');
      }
    } catch {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        }) + '\n'
      );
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startStdioServer();
}
