import test from 'node:test';
import assert from 'node:assert/strict';
import { ordinaryWebUrl, trackedTab, validTabCommand } from '../src/bridge/tab-control.js';

test('自動タブ操作は通常のウェブURLだけを受理する', () => {
  for (const url of ['https://x.com/home', 'https://example.com/a?q=1#part', 'http://www.example.com/']) {
    assert.ok(ordinaryWebUrl(url), url);
  }
  for (const url of ['chrome://settings', 'file:///test', 'javascript:alert(1)', 'https://user:pass@example.com/', 'http://127.0.0.1:52862/', 'http://0x7f000001/', 'http://[::1]/', 'https://node.tailnet.ts.net/', 'https://node.tailnet.ts.net./', 'http://router.home.arpa/', 'https://example.com:52864/', 'http://intranet/', 'https:///example.com/', 'https://@example.com/', 'https://example.com\\foo']) {
    assert.equal(ordinaryWebUrl(url), null, url);
  }
});

test('タブのハンドルは文書と期限に結び、端末・履歴を公開しない', () => {
  const ctx = { tabHandles: new Map() };
  const tab = { id: 27, title: '表示', url: 'https://example.com/work?secret=hidden#hash', active: false };
  const first = trackedTab(ctx, tab, 'document-1');
  const next = trackedTab(ctx, tab, 'document-1');
  assert.equal(first.origin, 'https://example.com');
  assert.equal(first.title, '表示');
  assert.equal(ctx.tabHandles.has(first.tabId), false);
  assert.equal(ctx.tabHandles.get(next.tabId).documentId, 'document-1');
  assert.equal(trackedTab(ctx, { ...tab, incognito: true }, 'document-1'), null);
  assert.equal(trackedTab(ctx, { ...tab, pendingUrl: 'https://example.com/next' }, 'document-1'), null);
  assert.equal(trackedTab(ctx, tab, undefined), null);
});

test('期限切れや未定義のタブ操作を受理しない', () => {
  const message = { id: crypto.randomUUID(), action: 'open', args: { url: 'https://x.com/home' }, deadline: Date.now() + 5000 };
  assert.ok(validTabCommand(message));
  assert.equal(validTabCommand({ ...message, deadline: Date.now() - 1 }), false);
  assert.equal(validTabCommand({ ...message, args: { url: '', arbitrary: true } }), false);
  assert.equal(validTabCommand({ ...message, action: 'close' }), false);
});
