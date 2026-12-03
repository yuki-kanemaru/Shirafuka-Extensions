// 疑似ページだけを開き、共有文書に対する限定操作を実 Chromium で検証する。
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pageAction } from '../../src/bridge/page-agent.js';

const candidates = [process.env.PLAYWRIGHT_MODULE_PATH, import.meta.url,
  path.join(homedir(), 'Documents', 'Program', 'codex-web-debug-tools', 'package.json')].filter(Boolean);
let chromium;
for (const candidate of candidates) {
  try { ({ chromium } = createRequire(candidate)('playwright')); break; } catch { /* 次の候補 */ }
}
if (!chromium) throw new Error('Playwright が見つかりません。PLAYWRIGHT_MODULE_PATH を確認してください。');
const root = path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright');
const executablePath = process.env.CHROMIUM_PATH ?? (existsSync(root) ? readdirSync(root)
  .filter((name) => /^chromium-\d+$/.test(name)).sort((a,b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  .map((name) => path.join(root, name, 'chrome-win64', 'chrome.exe')).find(existsSync) : undefined);
const browser = await chromium.launch({ executablePath, timeout: 10_000 });
try {
  const page = await browser.newPage();
  await page.route('https://browser-bridge.test/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
    <title>共有対象</title><h1>テストの本文</h1><p hidden>hidden-secret</p><p style="display:none">css-secret</p>
    <div aria-hidden="true">aria-secret</div><div data-private>private-secret</div>
    <form><input type="password" value="password-secret"><label>認証コード<textarea></textarea></label>
    <label for="draft">下書き</label><textarea id="draft"></textarea><button type="submit">送信</button></form>
    <label>コメント<textarea autocomplete="one-time-code"></textarea></label>
    <details><summary>追加説明</summary><p>詳細の本文</p></details>
    <a href="#section" onclick="window.unexpectedClick=true">ページ内リンク</a>
    <a href="/next">別ページ</a><div style="height:2000px"></div><h2 id="section">見出し</h2>` }));
  await page.goto('https://browser-bridge.test/');
  const expectedUrl = page.url();
  const shareId = 'test-shared-document';
  const act = (action, args = {}) => page.evaluate(pageAction, { action, expectedUrl, shareId, deadline: Date.now() + 3000, ...args });
  assert.equal((await act('read')).ok, false);
  assert.equal((await act('init')).value.url, expectedUrl);
  assert.equal((await act('mark')).ok, true);
  const marker = page.getByText('DSH 使用中', { exact: true });
  assert.equal(await marker.isVisible(), true);
  const { title, pageText, elements } = (await act('read')).value;
  assert.doesNotMatch(pageText, /DSH 使用中/);
  assert.equal(title, '共有対象');
  assert.match(pageText, /テストの本文/);
  assert.doesNotMatch(pageText, /secret|詳細の本文/);
  const byLabel = (list, label) => list.find((entry) => entry.label.includes(label));
  assert.equal(elements.length, 3);
  const draft = byLabel(elements, '下書き');
  const summary = byLabel(elements, '追加説明');
  const link = byLabel(elements, 'ページ内リンク');
  assert.equal((await act('fill', { elementId: draft.id, text: '未承認' })).ok, false);
  assert.equal((await act('preview', { kind: 'fill', elementId: draft.id })).value.label, draft.label);
  assert.equal((await act('fill', { elementId: draft.id, text: '期限切れ', approvedLabel: draft.label, deadline: Date.now() - 1 })).ok, false);
  await page.evaluate(() => { document.querySelector('#draft').addEventListener('input', () => { window.unexpectedInput = true; }); });
  assert.equal((await act('fill', { elementId: draft.id, text: 'テスト下書き', approvedLabel: draft.label })).value.status, 'filled');
  assert.equal(await page.locator('#draft').inputValue(), 'テスト下書き');
  assert.equal(await page.evaluate(() => window.unexpectedInput), undefined);
  assert.equal((await act('click', { elementId: link.id, approvedLabel: link.label })).value.status, 'clicked');
  assert.equal(page.url(), expectedUrl);
  assert.equal(await page.evaluate(() => window.unexpectedClick), undefined);
  assert.equal((await act('scroll', { direction: 'up' })).value.status, 'scrolled');
  assert.equal((await act('click', { elementId: summary.id, approvedLabel: summary.label })).value.status, 'clicked');
  assert.equal(await page.locator('details').getAttribute('open'), '');
  const fresh = (await act('read')).value.elements;
  assert.equal((await act('click', { elementId: summary.id, approvedLabel: summary.label })).ok, false);
  const freshSummary = byLabel(fresh, '追加説明');
  await page.locator('summary').evaluate((node) => { node.textContent = '別のラベル'; });
  assert.equal((await act('click', { elementId: freshSummary.id, approvedLabel: freshSummary.label })).ok, false);
  await page.evaluate(() => { history.pushState({}, '', '/next'); history.replaceState({}, '', '/'); });
  assert.equal((await act('read')).ok, false, 'SPAで元のURLへ戻っても共有を復元しない');
  assert.equal(await marker.count(), 0);
  await act('init');
  await page.reload();
  assert.equal((await act('read')).ok, false, 'リロード後は再共有が必要');
  console.log('ブラウザ共有ページ操作: 表示本文・限定操作・承認照合・遷移失効を確認しました。');
} finally {
  await browser.close();
}
