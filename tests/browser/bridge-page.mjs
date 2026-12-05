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
  const icon = page.locator('link[rel="icon"][href^="data:image/svg+xml,"]');
  assert.equal(await icon.count(), 1);
  assert.equal(await page.title(), '🟠DSH | 共有対象', '代替表示ではタブ名の頭に印を付ける');
  await page.evaluate(() => { document.title = 'ページ側で変更'; });
  await page.waitForFunction(() => document.title === '🟠DSH | ページ側で変更');
  await page.evaluate(() => { document.title = '共有対象'; });
  await page.waitForFunction(() => document.title === '🟠DSH | 共有対象');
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
  assert.equal(await icon.count(), 0);
  assert.equal(await page.title(), '共有対象', '共有終了でタブ名の印を外す');
  await act('init');
  await page.reload();
  assert.equal((await act('read')).ok, false, 'リロード後は再共有が必要');
  await page.route('https://classroom.google.com/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<a href="/c/course/a/task/details?usp=test" onclick="window.clicked=true">物理学 出席課題</a><a href="/c/course/a/task/submit">提出</a><a href="https://example.com/c/course/a/task/details">外部</a><nav><a href="/a/not-turned-in/all?usp=test" onclick="window.clicked=true">ToDo</a></nav><a href="/to-do">ToDo</a><a href="https://example.com/a/not-turned-in/all">ToDo</a>' }));
  await page.goto('https://classroom.google.com/u/1/todo');
  const classroom = (action, args = {}) => act(action, { expectedUrl: page.url(), ...args });
  assert.equal((await classroom('init')).ok, true);
  const [assignment, todo, ...others] = (await classroom('read')).value.elements;
  assert.deepEqual(others, []);
  assert.equal(todo.label, 'ToDoを開く');
  assert.equal((await classroom('click', { elementId: todo.id, approvedLabel: todo.label })).value.classroomAssignmentUrl,
    'https://classroom.google.com/u/1/a/not-turned-in/all');
  assert.match(assignment.label, /物理学 出席課題/);
  const linkResult = await classroom('click', { elementId: assignment.id, approvedLabel: assignment.label });
  assert.equal(linkResult.value.classroomAssignmentUrl, 'https://classroom.google.com/u/1/c/course/a/task/details');
  assert.equal(await page.evaluate(() => window.clicked), undefined);
  await page.route('https://classroom.google.com/u/1/h?authuser=school%40example.test', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<a href="/a/not-turned-in/all">ToDo</a><a href="/c/course/a/task/details?authuser=other%2Bwork%40example.test&amp;usp=test">アカウント指定</a><a href="/u/2/c/course/a/task/details">アカウント番号指定</a><a href="/c/course/a/task/details?authuser=bad%26next%3Dfoo">不正な指定</a>' }));
  await page.goto('https://classroom.google.com/u/1/h?authuser=school%40example.test');
  await classroom('init');
  const accountLinks = (await classroom('read')).value.elements;
  assert.deepEqual(accountLinks.map(({ url }) => url), [
    'https://classroom.google.com/a/not-turned-in/all',
    'https://classroom.google.com/c/course/a/task/details',
    'https://classroom.google.com/u/2/c/course/a/task/details',
    'https://classroom.google.com/c/course/a/task/details',
  ]);
  const paths = await Promise.all(accountLinks.map(({ id, label }) => classroom('click', { elementId: id, approvedLabel: label })));
  assert.deepEqual(paths.map((result) => result.value.classroomAssignmentUrl), [
    'https://classroom.google.com/a/not-turned-in/all?authuser=school%40example.test',
    'https://classroom.google.com/c/course/a/task/details?authuser=other%2Bwork%40example.test',
    'https://classroom.google.com/u/2/c/course/a/task/details',
    'https://classroom.google.com/c/course/a/task/details?authuser=school%40example.test',
  ]);
  await page.route('https://docs.google.com/forms/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<form><section role="listitem"><h2>単一選択</h2><div role="radiogroup"><div role="radio" aria-label="選択肢A" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">選択肢A</div></div></section><section role="listitem"><h2>複数選択</h2><div role="group"><div role="checkbox" aria-label="選択肢B" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">選択肢B</div></div></section><button type="submit">送信</button></form>` }));
  await page.goto('https://docs.google.com/forms/d/e/example/viewform');
  await classroom('init');
  const choices = (await classroom('read')).value.elements;
  assert.equal(choices.length, 2, '送信ボタンは候補に出ない');
  for (const choice of choices) {
    assert.match(choice.label, /未選択/);
    assert.equal((await classroom('click', { elementId: choice.id, approvedLabel: choice.label })).value.status, 'clicked');
  }
  assert.equal((await classroom('read')).value.elements.filter((choice) => choice.label.includes('（選択済み）')).length, 2);
  await page.route('https://docs.google.com/forms/d/e/extended/viewform', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<form onsubmit="window.sent=true; return false"><section id="first"><div role="listitem"><h2>短文回答</h2><input type="text" oninput="window.received=this.value"></div><div role="listitem"><h2>段落回答</h2><textarea></textarea></div><div role="listitem"><h2>地域</h2><select onchange="window.region=this.value"><option value="">選択してください</option><option value="tokyo">東京</option><option value="osaka" disabled>大阪</option></select></div><div role="listitem"><h2>認証コード</h2><input type="text"></div><button type="button" onclick="this.parentElement.hidden=true;document.querySelector('#second').hidden=false">次へ</button></section><section id="second" hidden><h2>最終セクション</h2><button type="button" onclick="this.parentElement.hidden=true;document.querySelector('#first').hidden=false">戻る</button><button type="submit">次へ</button><button type="submit">送信</button></section></form>` }));
  await page.goto('https://docs.google.com/forms/d/e/extended/viewform');
  await classroom('init');
  const fields = (await classroom('read')).value.elements;
  assert.equal(fields.length, 4, '認証項目と隠れた項目は対象外');
  async function fill(label, text) {
    const field = fields.find((entry) => entry.label.includes(label));
    return classroom('fill', { elementId: field.id, approvedLabel: field.label, text });
  }
  assert.equal((await fill('短文回答', '短い答え')).value.status, 'filled');
  assert.equal(await page.evaluate(() => window.received), '短い答え');
  assert.equal((await fill('段落回答', '1行目\n2行目')).value.status, 'filled');
  assert.equal((await fill('地域', '大阪')).ok, false);
  assert.equal((await fill('地域', '東京')).value.status, 'filled');
  assert.equal(await page.evaluate(() => window.region), 'tokyo');
  const next = fields.find((entry) => entry.label.includes('次へ'));
  assert.equal((await classroom('click', { elementId: next.id, approvedLabel: next.label })).value.status, 'clicked');
  const [back, ...unwanted] = (await classroom('read')).value.elements;
  assert.deepEqual(unwanted, [], '同じ「次へ」の表示でも送信型ボタンは除外する');
  assert.match(back.label, /戻る/);
  assert.equal((await classroom('click', { elementId: back.id, approvedLabel: back.label })).value.status, 'clicked');
  assert.equal(await page.evaluate(() => window.sent), undefined);
  await page.route('https://docs.google.com/forms/d/e/dropdown/viewform', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<form><div role="listitem"><h2>都道府県</h2><div role="listbox" aria-expanded="false" onclick="this.setAttribute('aria-expanded','true');this.firstElementChild.hidden=false"><span hidden role="option" aria-selected="false" onclick="event.stopPropagation();this.setAttribute('aria-selected','true');this.parentElement.setAttribute('aria-expanded','false')">東京</span>選択</div></div></form>` }));
  await page.goto('https://docs.google.com/forms/d/e/dropdown/viewform');
  await classroom('init');
  const [menu] = (await classroom('read')).value.elements;
  assert.match(menu.label, /プルダウンを開く/);
  assert.equal((await classroom('click', { elementId: menu.id, approvedLabel: menu.label })).value.status, 'clicked');
  const [option] = (await classroom('read')).value.elements;
  assert.match(option.label, /東京/);
  assert.equal((await classroom('click', { elementId: option.id, approvedLabel: option.label })).value.status, 'clicked');
  assert.equal(await page.getByRole('option').getAttribute('aria-selected'), 'true');
  console.log('ブラウザ共有ページ操作: 表示本文・限定操作・承認照合・遷移失効を確認しました。');
} finally {
  await browser.close();
}
