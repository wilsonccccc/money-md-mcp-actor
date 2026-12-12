#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { crawlSite, resolveApifyPaths, writeApifyOutputs } from './crawler.mjs';

/**
 * Read Apify Actor input JSON from APIFY_INPUT_JSON, Apify Cloud KVS API, local INPUT.json, or stdin.
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, fetchImpl?: typeof fetch }} [options]
 */
export async function readActorInput(options = {}) {
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (env.APIFY_INPUT_JSON) {
    return JSON.parse(env.APIFY_INPUT_JSON);
  }

  const { kvsDir, inputKey } = resolveApifyPaths(env, options.cwd);

  if (env.APIFY_TOKEN && env.APIFY_DEFAULT_KEY_VALUE_STORE_ID) {
    const base = (env.APIFY_API_BASE_URL || 'https://api.apify.com').replace(/\/$/, '');
    const storeId = encodeURIComponent(env.APIFY_DEFAULT_KEY_VALUE_STORE_ID);
    const key = encodeURIComponent(inputKey);
    const res = await fetchImpl(`${base}/v2/key-value-stores/${storeId}/records/${key}`, {
      headers: { Authorization: `Bearer ${env.APIFY_TOKEN}` },
    });
    if (res.ok) {
      const text = await res.text();
      if (text.trim()) return JSON.parse(text);
    } else if (res.status !== 404) {
      throw new Error(`Apify KVS INPUT fetch failed with HTTP ${res.status}`);
    }
  }

  const inputPath = path.join(kvsDir, `${inputKey}.json`);
  try {
    const raw = await fs.readFile(inputPath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
    const stdinText = Buffer.concat(chunks).toString('utf8').trim();
    if (stdinText) return JSON.parse(stdinText);
  }

  throw new Error(`No Actor input found at ${inputPath}, APIFY_INPUT_JSON, or stdin.`);
}

/**
 * Record and optionally dispatch an Apify Pay-Per-Event charge when running on Apify.
 * @param {string} eventName
 * @param {number} count
 * @param {Array<object>} ppeEvents
 * @param {{ env?: Record<string, string | undefined>, fetchImpl?: typeof fetch }} [ctx]
 */
async function recordPpeEvent(eventName, count, ppeEvents, ctx = {}) {
  const env = ctx.env || process.env;
  const fetchImpl = ctx.fetchImpl || globalThis.fetch;
  const entry = {
    eventName,
    count,
    timestamp: new Date().toISOString(),
  };

  if (env.APIFY_TOKEN && env.APIFY_ACTOR_RUN_ID) {
    try {
      const base = (env.APIFY_API_BASE_URL || 'https://api.apify.com').replace(/\/$/, '');
      await fetchImpl(`${base}/v2/actor-runs/${env.APIFY_ACTOR_RUN_ID}/charge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.APIFY_TOKEN}`,
        },
        body: JSON.stringify({ eventName, count }),
      });
      entry.chargedRemote = true;
    } catch (err) {
      entry.chargedRemote = false;
      entry.chargeError = err.message;
    }
  }

  ppeEvents.push(entry);
}

/**
 * Execute the full Apify Actor run lifecycle: read input -> crawl -> write outputs.
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, fetchImpl?: typeof fetch, input?: object }} [options]
 */
export async function runActor(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const input = options.input || (await readActorInput({ env, cwd, fetchImpl }));

  const ppeEvents = [];
  await recordPpeEvent('apify-actor-start', 1, ppeEvents, { env, fetchImpl });

  const crawlResult = await crawlSite(input, {
    fetchImpl,
    onPageExtracted: async () => {
      await recordPpeEvent('page-extracted', 1, ppeEvents, { env, fetchImpl });
    },
  });

  if (!crawlResult.ok) {
    throw new Error(crawlResult.error || 'Crawl failed.');
  }

  const storageInfo = await writeApifyOutputs(crawlResult, { env, cwd, ppeEvents, fetchImpl });
  return {
    ok: true,
    budget: crawlResult.budget,
    pagesCount: crawlResult.pages.length,
    skippedCount: crawlResult.skipped.length,
    ppeEventsCount: ppeEvents.length,
    ...storageInfo,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runActor()
    .then((summary) => {
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    })
    .catch((err) => {
      process.stderr.write(`money-md-mcp-actor error: ${err.message}\n`);
      process.exitCode = 1;
    });
}
