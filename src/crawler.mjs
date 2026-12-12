import fs from 'node:fs/promises';
import path from 'node:path';
import { htmlToMarkdown } from './html-to-md.mjs';

const USER_AGENT = 'money-md-mcp-actor/1.0 (+https://github.com/mheci/money-md-mcp-actor)';
const DEFAULT_TIMEOUT_MS = 15000;

/**
 * Safely read a header from Fetch Headers or plain object.
 * @param {Headers | Record<string, string> | undefined} headers
 * @param {string} name
 * @returns {string}
 */
function getHeader(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return headers.get(name) || '';
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return String(v ?? '');
  }
  return '';
}

/**
 * Normalize startUrls from Apify RequestList objects or plain URL strings.
 * @param {Array<string | { url?: string }>} startUrls
 * @returns {string[]}
 */
export function normalizeStartUrls(startUrls) {
  if (!Array.isArray(startUrls)) return [];
  const out = [];
  const seen = new Set();
  for (const item of startUrls) {
    const raw = typeof item === 'string' ? item : item?.url;
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      parsed.hash = '';
      const normalized = parsed.toString();
      if (!seen.has(normalized)) {
        seen.add(normalized);
        out.push(normalized);
      }
    } catch {
      // Ignore malformed URL entries.
    }
  }
  return out;
}

/**
 * Parse robots.txt into a path-matching predicate for our user-agent or '*'.
 * @param {string} robotsText
 * @param {string} [agentName]
 * @returns {{ allows: (pathname: string) => boolean, rulesCount: number }}
 */
export function parseRobotsTxt(robotsText, agentName = 'money-md-mcp-actor') {
  if (!robotsText || typeof robotsText !== 'string') {
    return { allows: () => true, rulesCount: 0 };
  }

  const lines = robotsText.split(/\r?\n/);
  const groups = [];
  let currentAgents = [];
  let currentRules = [];

  const flushGroup = () => {
    if (currentAgents.length > 0 && currentRules.length > 0) {
      groups.push({ agents: currentAgents, rules: currentRules });
    }
    currentAgents = [];
    currentRules = [];
  };

  let sawDirective = false;
  for (const rawLine of lines) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;

    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (sawDirective) flushGroup();
      sawDirective = false;
      currentAgents.push(value.toLowerCase());
    } else if (field === 'disallow' || field === 'allow') {
      sawDirective = true;
      if (value) {
        currentRules.push({ type: field, pattern: value });
      }
    }
  }
  flushGroup();

  const lowerAgent = agentName.toLowerCase();
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && lowerAgent.includes(a)));
  const wildcard = groups.filter((g) => g.agents.includes('*'));
  const activeRules = (specific.length > 0 ? specific : wildcard).flatMap((g) => g.rules);

  if (activeRules.length === 0) {
    return { allows: () => true, rulesCount: 0 };
  }

  return {
    rulesCount: activeRules.length,
    allows(pathname) {
      const target = pathname || '/';
      let bestMatch = null;
      for (const rule of activeRules) {
        if (target.startsWith(rule.pattern)) {
          if (
            !bestMatch ||
            rule.pattern.length > bestMatch.pattern.length ||
            (rule.pattern.length === bestMatch.pattern.length && rule.type === 'allow')
          ) {
            bestMatch = rule;
          }
        }
      }
      return bestMatch ? bestMatch.type !== 'disallow' : true;
    },
  };
}

/**
 * Sanitize text for single-line llms.txt Markdown index entries.
 * @param {string} text
 * @returns {string}
 */
function sanitizeLine(text) {
  return String(text || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Build llmstxt.org-compliant llms.txt and llms-full.txt outputs from crawled pages.
 * @param {{ pages: Array<object>, siteTitle?: string, siteSummary?: string, rootUrl?: string }} params
 */
export function buildLlmsTxt({ pages, siteTitle, siteSummary, rootUrl }) {
  const firstPage = pages[0];
  let defaultTitle = 'Site Documentation';
  if (rootUrl) {
    try {
      defaultTitle = new URL(rootUrl).hostname;
    } catch {
      defaultTitle = rootUrl;
    }
  }

  const h1 = sanitizeLine(siteTitle || firstPage?.title || defaultTitle);
  const summary = sanitizeLine(
    siteSummary ||
      firstPage?.description ||
      `Form-aware Markdown index generated from ${pages.length} crawled page(s).`
  );

  const indexLines = [`# ${h1}`, '', `> ${summary}`, '', '## Pages', ''];
  const fullChunks = [`# ${h1}`, '', `> ${summary}`];

  for (const page of pages) {
    const pageTitle = sanitizeLine(page.title || page.url);
    const desc = sanitizeLine(page.description || '');
    indexLines.push(desc ? `- [${pageTitle}](${page.url}): ${desc}` : `- [${pageTitle}](${page.url})`);

    fullChunks.push('', '---', '', `## ${pageTitle}`, '', `Source: ${page.url}`);
    if (page.formFieldsCount > 0) {
      fullChunks.push(`Form fields captured: ${page.formFieldsCount}`);
    }
    fullChunks.push('', page.markdown || '');
  }

  return {
    llmsTxt: indexLines.join('\n').trim() + '\n',
    llmsFullTxt: fullChunks.join('\n').trim() + '\n',
  };
}

/**
 * Crawl startUrls via BFS with robots.txt support and hard page/budget caps.
 * @param {object} input
 * @param {{ fetchImpl?: typeof fetch, onPageExtracted?: (record: object) => Promise<void> | void, now?: () => string }} [deps]
 */
export async function crawlSite(input = {}, deps = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const now = deps.now || (() => new Date().toISOString());
  const seeds = normalizeStartUrls(input.startUrls);

  if (seeds.length === 0) {
    return {
      ok: false,
      error: 'Input "startUrls" must contain at least one valid http(s) URL.',
    };
  }

  const requestedMaxPages = Math.max(1, Math.floor(Number(input.maxPages ?? 25)));
  const hardBudgetPages = Math.max(1, Math.floor(Number(input.maxBudgetPages ?? 50)));
  const effectiveMaxPages = Math.min(requestedMaxPages, hardBudgetPages);
  const maxDepth = Math.max(0, Math.floor(Number(input.maxDepth ?? 2)));
  const sameOriginOnly = input.sameOriginOnly !== false;
  const includeHiddenForms = input.includeHiddenForms === true;
  const generateLlmsTxt = input.generateLlmsTxt !== false;
  const respectRobotsTxt = input.respectRobotsTxt !== false;
  const timeoutMs = Math.max(1000, Math.floor(Number(input.timeoutMs ?? DEFAULT_TIMEOUT_MS)));

  const seedOrigins = new Set(seeds.map((u) => new URL(u).origin));
  const robotsCache = new Map();
  const visited = new Set();
  const queue = [];

  for (const seed of seeds) {
    visited.add(seed);
    queue.push({ url: seed, depth: 0 });
  }

  const getRobotsPolicy = async (origin) => {
    if (!respectRobotsTxt) return { allows: () => true };
    if (robotsCache.has(origin)) return robotsCache.get(origin);

    let policy = { allows: () => true };
    try {
      const res = await fetchImpl(`${origin}/robots.txt`, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res && res.ok) {
        const text = await res.text();
        policy = parseRobotsTxt(text);
      }
    } catch {
      // Fail open when robots.txt is unreachable.
    }
    robotsCache.set(origin, policy);
    return policy;
  };

  const pages = [];
  const skipped = [];
  let pagesAttempted = 0;
  let budgetCapReached = false;

  while (queue.length > 0) {
    if (pages.length >= effectiveMaxPages) {
      budgetCapReached = true;
      break;
    }

    const current = queue.shift();
    let parsedUrl;
    try {
      parsedUrl = new URL(current.url);
    } catch {
      continue;
    }

    if (respectRobotsTxt) {
      const policy = await getRobotsPolicy(parsedUrl.origin);
      if (!policy.allows(parsedUrl.pathname)) {
        skipped.push({ url: current.url, reason: 'robots.txt disallow' });
        continue;
      }
    }

    pagesAttempted += 1;
    let res;
    try {
      res = await fetchImpl(current.url, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      skipped.push({ url: current.url, reason: `fetch error: ${err.message}` });
      continue;
    }

    if (!res || !res.ok) {
      skipped.push({ url: current.url, reason: `HTTP ${res?.status ?? 'error'}` });
      continue;
    }

    const contentType = getHeader(res.headers, 'content-type').toLowerCase();
    if (contentType && !contentType.includes('text/html') && !contentType.includes('application/xhtml+xml')) {
      skipped.push({ url: current.url, reason: `non-HTML content-type: ${contentType}` });
      continue;
    }

    const html = await res.text();
    const finalUrl = res.url || current.url;
    const extracted = htmlToMarkdown(html, {
      baseUrl: finalUrl,
      includeHidden: includeHiddenForms,
      includeFormsMetadata: true,
    });

    if (!extracted.ok) {
      skipped.push({ url: current.url, reason: extracted.error });
      continue;
    }

    const record = {
      url: finalUrl,
      title: extracted.title,
      description: extracted.description,
      depth: current.depth,
      status: res.status || 200,
      formFieldsCount: extracted.stats.formFieldsCount,
      formFields: extracted.formFields,
      markdownBytes: extracted.stats.markdownBytes,
      linksCount: extracted.stats.linksCount,
      markdown: extracted.markdown,
      crawledAt: now(),
    };

    pages.push(record);
    if (typeof deps.onPageExtracted === 'function') {
      await deps.onPageExtracted(record);
    }

    if (pages.length >= effectiveMaxPages) {
      if (queue.length > 0 || (current.depth < maxDepth && extracted.links.length > 0)) {
        budgetCapReached = true;
      }
      break;
    }

    if (current.depth < maxDepth) {
      for (const link of extracted.links) {
        let linkUrl;
        try {
          linkUrl = new URL(link.href);
        } catch {
          continue;
        }
        linkUrl.hash = '';
        const normalized = linkUrl.toString();
        if (sameOriginOnly && !seedOrigins.has(linkUrl.origin)) continue;
        if (visited.has(normalized)) continue;
        visited.add(normalized);
        queue.push({ url: normalized, depth: current.depth + 1 });
      }
    }
  }

  let llmsTxt = null;
  let llmsFullTxt = null;
  if (generateLlmsTxt) {
    const built = buildLlmsTxt({
      pages,
      siteTitle: input.siteTitle,
      siteSummary: input.siteSummary,
      rootUrl: seeds[0],
    });
    llmsTxt = built.llmsTxt;
    llmsFullTxt = built.llmsFullTxt;
  }

  return {
    ok: true,
    pages,
    skipped,
    llmsTxt,
    llmsFullTxt,
    budget: {
      requestedMaxPages,
      maxBudgetPages: hardBudgetPages,
      effectiveMaxPages,
      pagesAttempted,
      pagesExtracted: pages.length,
      budgetRemaining: Math.max(0, effectiveMaxPages - pages.length),
      budgetCapReached,
    },
  };
}

/**
 * Resolve Apify local or container dataset and key-value store directories.
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [cwd]
 */
export function resolveApifyPaths(env = process.env, cwd = process.cwd()) {
  const storageDir = env.APIFY_LOCAL_STORAGE_DIR || path.resolve(cwd, 'storage');
  const datasetId = env.APIFY_DEFAULT_DATASET_ID || 'default';
  const kvsId = env.APIFY_DEFAULT_KEY_VALUE_STORE_ID || 'default';
  const datasetDir = env.APIFY_DEFAULT_DATASET_DIR || path.join(storageDir, 'datasets', datasetId);
  const kvsDir = env.APIFY_DEFAULT_KEY_VALUE_STORE_DIR || path.join(storageDir, 'key_value_stores', kvsId);
  const inputKey = env.APIFY_INPUT_KEY || 'INPUT';
  return { storageDir, datasetDir, kvsDir, inputKey };
}

/**
 * Persist crawl results into Apify-compatible Dataset and Key-Value Store files.
 * @param {object} crawlResult
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, ppeEvents?: Array<object> }} [options]
 */
export async function writeApifyOutputs(crawlResult, options = {}) {
  const { datasetDir, kvsDir } = resolveApifyPaths(options.env, options.cwd);
  await fs.mkdir(datasetDir, { recursive: true });
  await fs.mkdir(kvsDir, { recursive: true });

  const filesWritten = [];

  for (let idx = 0; idx < crawlResult.pages.length; idx++) {
    const fileName = `${String(idx + 1).padStart(9, '0')}.json`;
    const filePath = path.join(datasetDir, fileName);
    await fs.writeFile(filePath, JSON.stringify(crawlResult.pages[idx], null, 2), 'utf8');
    filesWritten.push(filePath);
  }

  if (crawlResult.llmsTxt !== null) {
    const llmsPath = path.join(kvsDir, 'llms.txt');
    await fs.writeFile(llmsPath, crawlResult.llmsTxt, 'utf8');
    filesWritten.push(llmsPath);
  }

  if (crawlResult.llmsFullTxt !== null) {
    const llmsFullPath = path.join(kvsDir, 'llms-full.txt');
    await fs.writeFile(llmsFullPath, crawlResult.llmsFullTxt, 'utf8');
    filesWritten.push(llmsFullPath);
  }

  const outputPayload = {
    ok: crawlResult.ok,
    budget: crawlResult.budget,
    pagesCount: crawlResult.pages.length,
    skippedCount: crawlResult.skipped.length,
    skipped: crawlResult.skipped,
    ppeEvents: options.ppeEvents || [],
    pages: crawlResult.pages.map((p) => ({
      url: p.url,
      title: p.title,
      depth: p.depth,
      status: p.status,
      formFieldsCount: p.formFieldsCount,
      markdownBytes: p.markdownBytes,
    })),
  };

  const outputPath = path.join(kvsDir, 'OUTPUT.json');
  await fs.writeFile(outputPath, JSON.stringify(outputPayload, null, 2), 'utf8');
  filesWritten.push(outputPath);

  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  let remoteSynced = false;

  if (env.APIFY_TOKEN) {
    const base = (env.APIFY_API_BASE_URL || 'https://api.apify.com').replace(/\/$/, '');
    const authHeader = { Authorization: `Bearer ${env.APIFY_TOKEN}` };

    if (env.APIFY_DEFAULT_DATASET_ID && crawlResult.pages.length > 0) {
      const dsRes = await fetchImpl(
        `${base}/v2/datasets/${encodeURIComponent(env.APIFY_DEFAULT_DATASET_ID)}/items`,
        {
          method: 'POST',
          headers: { ...authHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify(crawlResult.pages),
        }
      );
      if (!dsRes.ok) {
        throw new Error(`Apify Dataset push failed with HTTP ${dsRes.status}`);
      }
    }

    if (env.APIFY_DEFAULT_KEY_VALUE_STORE_ID) {
      const storeId = encodeURIComponent(env.APIFY_DEFAULT_KEY_VALUE_STORE_ID);
      const putRecord = async (key, body, contentType) => {
        const res = await fetchImpl(`${base}/v2/key-value-stores/${storeId}/records/${encodeURIComponent(key)}`, {
          method: 'PUT',
          headers: { ...authHeader, 'Content-Type': contentType },
          body,
        });
        if (!res.ok) {
          throw new Error(`Apify KVS PUT ${key} failed with HTTP ${res.status}`);
        }
      };

      await putRecord('OUTPUT', JSON.stringify(outputPayload, null, 2), 'application/json; charset=utf-8');
      if (crawlResult.llmsTxt !== null) {
        await putRecord('llms.txt', crawlResult.llmsTxt, 'text/markdown; charset=utf-8');
      }
      if (crawlResult.llmsFullTxt !== null) {
        await putRecord('llms-full.txt', crawlResult.llmsFullTxt, 'text/markdown; charset=utf-8');
      }
    }
    remoteSynced = true;
  }

  return { datasetDir, kvsDir, outputPath, filesWritten, remoteSynced };
}
