import test from 'node:test';
import assert from 'node:assert/strict';
import { htmlToMarkdown } from '../src/html-to-md.mjs';

test('htmlToMarkdown preserves prefilled inputs, textarea, select, and checkboxes (issue #5922)', () => {
  const html = `
    <!doctype html>
    <html>
      <head>
        <title>Account Settings</title>
        <meta name="description" content="Manage profile and billing preferences.">
      </head>
      <body>
        <h1>Profile Form</h1>
        <form>
          <label for="email">Email Address</label>
          <input id="email" name="email" type="email" value="alice@example.com" />

          <label for="secret">API Token</label>
          <input id="secret" name="api_token" type="password" value="super-secret" />

          <input type="hidden" name="csrf" value="tok_123" />

          <label for="bio">Bio</label>
          <textarea id="bio" name="bio">Building MCP tools</textarea>

          <label for="tier">Plan Tier</label>
          <select id="tier" name="tier">
            <option value="free">Free</option>
            <option value="pro" selected>Pro Plan</option>
          </select>

          <input id="alerts" type="checkbox" name="alerts" value="yes" checked />
          <label for="alerts">Enable Alerts</label>
        </form>
        <p>Read the <a href="/docs/api">API Docs</a> or <a href="javascript:alert(1)">bad link</a>.</p>
      </body>
    </html>
  `;

  const res = htmlToMarkdown(html, { baseUrl: 'https://example.com/settings' });
  assert.equal(res.ok, true);
  assert.equal(res.title, 'Account Settings');
  assert.equal(res.description, 'Manage profile and billing preferences.');
  assert.match(res.markdown, /\[input Email Address: `alice@example\.com`\]/);
  assert.match(res.markdown, /\[input API Token: `\[REDACTED\]`\]/);
  assert.match(res.markdown, /\[textarea Bio: `Building MCP tools`\]/);
  assert.match(res.markdown, /\[select Plan Tier: `Pro Plan \(pro\)`\]/);
  assert.match(res.markdown, /\[x\] Enable Alerts \(yes\)/);
  assert.doesNotMatch(res.markdown, /tok_123/);

  assert.equal(res.stats.formFieldsCount, 5);
  assert.equal(res.links.length, 1);
  assert.equal(res.links[0].href, 'https://example.com/docs/api');

  const withHidden = htmlToMarkdown(html, {
    baseUrl: 'https://example.com/settings',
    includeHidden: true,
  });
  assert.match(withHidden.markdown, /tok_123/);
  assert.equal(withHidden.stats.formFieldsCount, 6);
});
