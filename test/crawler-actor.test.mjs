import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { crawlSite, parseRobotsTxt } from '../src/crawler.mjs';
import { runActor } from '../src/actor.mjs';

function createMockFetch(pagesMap) {
  return async (url) => {
    const key = String(url);
    const entry = pagesMap[key];
    if (!entry) {
      return {
        ok: false,
        status: 404,
        url: key,
        headers: new Headers({ 'content-type': 'text/plain' }),
        text: async () => 'Not Found',
      };
    }
    return {
      ok: entry.status ? entry.status < 400 : true,
      status: entry.status ?? 200,
      url: key,
      headers: new Headers({ 'content-type': entry.contentType || 'text/html; charset=utf-8' }),
      text: async () => entry.body,
    };
  };
}

test('parseRobotsTxt honors Allow/Disallow longest match', () => {
  const policy = parseRobotsTxt(`
    User-agent: *
    Disallow: /private
    Allow: /private/public-guide
  `);
  assert.equal(policy.allows('/docs'), true);
  assert.equal(policy.allows('/private/secret'), false);
  assert.equal(policy.allows('/private/public-guide'), true);
});

test('crawlSite performs robots-respecting BFS and builds llms.txt & llms-full.txt', async () => {
  const mockFetch = createMockFetch({
    'https://docs.example.com/robots.txt': {
      contentType: 'text/plain',
      body: 'User-agent: *\nDisallow: /admin\n',
    },
    'https://docs.example.com/': {
      body: `
        <html>
          <head><title>Example Docs</title><meta name="description" content="Official API docs." /></head>
          <body>
            <h1>Welcome</h1>
            <a href="/guide">Guide</a>
            <a href="/admin">Admin</a>
            <a href="https://other.example.org/ext">External</a>
          </body>
        </html>
      `,
    },
    'https://docs.example.com/guide': {
      body: `
        <html>
          <head><title>Quickstart Guide</title></head>
          <body>
            <p>Configure your endpoint below.</p>
            <input name="endpoint" value="https://api.example.com/v1" />
            <a href="/deep">Deep Page</a>
          </body>
        </html>
      `,
    },
    'https://docs.example.com/admin': {
      body: '<html><title>Admin</title><body>Secret</body></html>',
    },
    'https://docs.example.com/deep': {
      body: '<html><title>Deep Page</title><body>Depth 2 content.</body></html>',
    },
  });

  const res = await crawlSite(
    {
      startUrls: [{ url: 'https://docs.example.com/' }],
      maxPages: 10,
      maxBudgetPages: 10,
      maxDepth: 1,
      sameOriginOnly: true,
      generateLlmsTxt: true,
    },
    { fetchImpl: mockFetch, now: () => '2026-12-12T00:00:00.000Z' }
  );

  assert.equal(res.ok, true);
  assert.equal(res.pages.length, 2);
  assert.deepEqual(
    res.pages.map((p) => p.url),
    ['https://docs.example.com/', 'https://docs.example.com/guide']
  );
  assert.equal(res.skipped.some((s) => s.url.endsWith('/admin') && s.reason === 'robots.txt disallow'), true);
  assert.match(res.llmsTxt, /^# Example Docs/m);
  assert.match(res.llmsTxt, /- \[Quickstart Guide\]\(https:\/\/docs\.example\.com\/guide\)/);
  assert.match(res.llmsFullTxt, /\[input endpoint: `https:\/\/api\.example\.com\/v1`\]/);
});

test('crawlSite enforces hard maxBudgetPages cap even when maxPages is higher', async () => {
  const mockFetch = createMockFetch({
    'https://cap.example.com/': {
      body: '<html><title>Root</title><body><a href="/p1">1</a><a href="/p2">2</a><a href="/p3">3</a></body></html>',
    },
    'https://cap.example.com/p1': { body: '<html><title>P1</title><body>Page 1</body></html>' },
    'https://cap.example.com/p2': { body: '<html><title>P2</title><body>Page 2</body></html>' },
    'https://cap.example.com/p3': { body: '<html><title>P3</title><body>Page 3</body></html>' },
  });

  const res = await crawlSite(
    {
      startUrls: ['https://cap.example.com/'],
      maxPages: 50,
      maxBudgetPages: 2,
      maxDepth: 2,
      respectRobotsTxt: false,
    },
    { fetchImpl: mockFetch }
  );

  assert.equal(res.ok, true);
  assert.equal(res.pages.length, 2);
  assert.equal(res.budget.effectiveMaxPages, 2);
  assert.equal(res.budget.budgetRemaining, 0);
  assert.equal(res.budget.budgetCapReached, true);
});

test('runActor executes INPUT.json -> OUTPUT.json, llms.txt, llms-full.txt, and dataset round-trip', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'money-md-actor-'));
  try {
    const kvsDir = path.join(tmpDir, 'storage', 'key_value_stores', 'default');
    await fs.mkdir(kvsDir, { recursive: true });
    await fs.writeFile(
      path.join(kvsDir, 'INPUT.json'),
      JSON.stringify({
        startUrls: [{ url: 'https://actor.example.com/' }],
        maxPages: 5,
        maxBudgetPages: 5,
        maxDepth: 1,
        respectRobotsTxt: false,
      }),
      'utf8'
    );

    const mockFetch = createMockFetch({
      'https://actor.example.com/': {
        body: '<html><head><title>Actor Home</title></head><body><a href="/form">Form</a></body></html>',
      },
      'https://actor.example.com/form': {
        body: '<html><head><title>Actor Form</title></head><body><input name="plan" value="starter" /></body></html>',
      },
    });

    const summary = await runActor({
      cwd: tmpDir,
      env: {},
      fetchImpl: mockFetch,
    });

    assert.equal(summary.ok, true);
    assert.equal(summary.pagesCount, 2);
    assert.equal(summary.ppeEventsCount, 3); // 1 start + 2 pages

    const outputJson = JSON.parse(await fs.readFile(path.join(kvsDir, 'OUTPUT.json'), 'utf8'));
    assert.equal(outputJson.pagesCount, 2);
    assert.equal(outputJson.ppeEvents[0].eventName, 'apify-actor-start');
    assert.equal(outputJson.ppeEvents[1].eventName, 'page-extracted');

    const llmsTxt = await fs.readFile(path.join(kvsDir, 'llms.txt'), 'utf8');
    assert.match(llmsTxt, /Actor Form/);

    const llmsFullTxt = await fs.readFile(path.join(kvsDir, 'llms-full.txt'), 'utf8');
    assert.match(llmsFullTxt, /\[input plan: `starter`\]/);

    const datasetDir = path.join(tmpDir, 'storage', 'datasets', 'default');
    const row1 = JSON.parse(await fs.readFile(path.join(datasetDir, '000000001.json'), 'utf8'));
    const row2 = JSON.parse(await fs.readFile(path.join(datasetDir, '000000002.json'), 'utf8'));
    assert.equal(row1.title, 'Actor Home');
    assert.equal(row2.formFieldsCount, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
