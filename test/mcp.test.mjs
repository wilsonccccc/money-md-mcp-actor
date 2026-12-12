import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleRpcMessage, PROTOCOL_VERSION, SERVER_INFO, TOOLS } from '../src/mcp.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, '..');

test('MCP initialize, ping, and tools/list return expected protocol and schemas', async () => {
  const initRes = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.equal(initRes.result.protocolVersion, PROTOCOL_VERSION);
  assert.deepEqual(initRes.result.serverInfo, SERVER_INFO);

  const pingRes = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pingRes.result, {});

  const listRes = await handleRpcMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepEqual(
    listRes.result.tools.map((t) => t.name),
    TOOLS.map((t) => t.name)
  );

  const notifRes = await handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes, null);
});

test('MCP tools/call fetch_form_markdown and generate_llms_txt work with mocked fetchImpl', async () => {
  const mockFetch = async (url) => {
    const key = String(url);
    if (key.endsWith('/robots.txt')) {
      return { ok: false, status: 404, url: key, headers: new Headers(), text: async () => '' };
    }
    if (key === 'https://mcp.example.com/') {
      return {
        ok: true,
        status: 200,
        url: key,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () =>
          '<html><head><title>MCP Demo</title></head><body><input name="env" value="prod" /><a href="/sub">Sub</a></body></html>',
      };
    }
    if (key === 'https://mcp.example.com/sub') {
      return {
        ok: true,
        status: 200,
        url: key,
        headers: new Headers({ 'content-type': 'text/html' }),
        text: async () => '<html><head><title>Sub Page</title></head><body><p>Nested docs</p></body></html>',
      };
    }
    return { ok: false, status: 404, url: key, headers: new Headers(), text: async () => '404' };
  };

  const fetchCall = await handleRpcMessage(
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'fetch_form_markdown',
        arguments: { url: 'https://mcp.example.com/' },
      },
    },
    { fetchImpl: mockFetch }
  );

  assert.equal(fetchCall.result.isError, false);
  const parsedFetch = JSON.parse(fetchCall.result.content[0].text);
  assert.equal(parsedFetch.formFieldsCount, 1);
  assert.match(parsedFetch.markdown, /\[input env: `prod`\]/);

  const llmsCall = await handleRpcMessage(
    {
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'generate_llms_txt',
        arguments: {
          url: 'https://mcp.example.com/',
          maxPages: 5,
          maxBudgetPages: 5,
        },
      },
    },
    { fetchImpl: mockFetch }
  );

  assert.equal(llmsCall.result.isError, false);
  const parsedLlms = JSON.parse(llmsCall.result.content[0].text);
  assert.equal(parsedLlms.pages.length, 2);
  assert.match(parsedLlms.llmsTxt, /Sub Page/);
  assert.match(parsedLlms.llmsFullTxt, /\[input env: `prod`\]/);
});

test('MCP stdio server handles JSON-RPC lines over stdin/stdout', async () => {
  const child = spawn(process.execPath, ['src/mcp.mjs'], {
    cwd: PROJECT_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = [];
  let buffer = '';

  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP stdio test timed out')), 5000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line));
      }
      if (responses.length >= 2) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }) + '\n');
  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'fetch_form_markdown',
        arguments: { html: '<form><input name="q" value="llms.txt" /></form>' },
      },
    }) + '\n'
  );
  child.stdin.end();

  await done;
  assert.equal(responses[0].id, 1);
  assert.equal(responses[0].result.serverInfo.name, 'money-md-mcp-actor');
  assert.equal(responses[1].id, 2);
  const payload = JSON.parse(responses[1].result.content[0].text);
  assert.match(payload.markdown, /\[input q: `llms\.txt`\]/);
});
