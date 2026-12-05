// 個人のプロファイルには触れず、実際の拡張ポップアップと中継を一時プロファイルで検証する。
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { BROWSER_PORT, startRelay } from '../../browser-relay/relay.js';
import { makeTlsFixture } from './bridge-tls-fixture.mjs';
import { Client } from '../../browser-relay/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../../browser-relay/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';

const bases = [process.env.PLAYWRIGHT_MODULE_PATH, import.meta.url,
  path.join(homedir(), 'Documents', 'Program', 'codex-web-debug-tools', 'package.json')].filter(Boolean);
let chromium;
for (const base of bases) {
  try { ({ chromium } = createRequire(base)('playwright')); break; } catch { /* 次の候補 */ }
}
if (!chromium) throw new Error('Playwright が見つかりません。PLAYWRIGHT_MODULE_PATH を確認してください。');
const browserRoot = path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright');
const executablePath = process.env.CHROMIUM_PATH ?? (existsSync(browserRoot) ? readdirSync(browserRoot)
  .filter((name) => /^chromium-\d+$/.test(name)).sort((a,b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  .map((name) => path.join(browserRoot, name, 'chrome-win64', 'chrome.exe')).find(existsSync) : undefined);
const extensionPath = fileURLToPath(new URL('../../', import.meta.url));
const automatic = process.argv.includes('--tabs');
const token = randomBytes(32).toString('base64url');
const mcpToken = randomBytes(32).toString('base64url');
let runtime;
const tlsFixture = await makeTlsFixture(() => runtime.browserPort);
runtime = await startRelay({ memory: true, token, mcpToken, browserPort: 0, privatePort: 0, host: tlsFixture.authority }).catch(async (error) => {
  await tlsFixture.close();
  throw error;
});
const admin = `http://127.0.0.1:${runtime.privatePort}`;
const fixture = automatic ? createServer((request, response) => {
  const label = request.url.startsWith('/home') ? '自宅テスト' : '手元テスト';
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<title>${label}</title><h1>${label}の本文</h1><details><summary>詳細を見る</summary><p>詳細</p></details><label>下書き<textarea id="draft"></textarea></label><div style="height:3000px"></div>`);
}) : null;
if (fixture) { fixture.listen(0, '127.0.0.1'); await once(fixture, 'listening'); }
const fixtureOrigin = fixture ? `http://bridge-fixture.test:${fixture.address().port}` : 'https://bridge-fixture.test';
const fixtureDns = '--host-resolver-rules=MAP bridge-fixture.test 127.0.0.1';
const browsers = [];
const client = new Client({ name: 'shirafuka-bridge-e2e', version: '1.0.0' });
async function until(callback, message) {
  const expires = Date.now() + 6000;
  do {
    const result = await callback();
    if (result) return result;
    await delay(100);
  } while (Date.now() < expires);
  throw new Error(message);
}
async function openPopup(device) {
  const find = async () => {
    const { targetInfos } = await device.session.send('Target.getTargets', { filter: [{ type: 'page' }] });
    return targetInfos.find((entry) => entry.url === device.popupUrl);
  };
  let popup = await find();
  if (!popup) {
    await device.page.bringToFront();
    await device.session.send('Extensions.triggerAction', { id: device.id, targetId: device.targetId });
    popup = await until(find, 'ツールバーのポップアップが見つかりません。');
  }
  if (device.popup?.targetId === popup.targetId) return device.popup;
  // Chrome はポップアップを通常の Playwright Page として公開しない。
  const { sessionId } = await device.session.send('Target.attachToTarget', { targetId: popup.targetId });
  let next = 0;
  const send = async (method, params) => {
    const id = ++next;
    let receive;
    const reply = new Promise((resolve, reject) => {
      receive = (event) => {
        if (event.sessionId !== sessionId) return;
        const data = JSON.parse(event.message);
        if (data.id !== id) return;
        if (data.error) reject(new Error(`${method}: ${data.error.message}`));
        else resolve(data.result);
      };
      device.session.on('Target.receivedMessageFromTarget', receive);
    });
    const timeout = AbortSignal.timeout(6000);
    try {
      await device.session.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) });
      return await Promise.race([reply, new Promise((_, reject) => timeout.addEventListener('abort', () => reject(new Error(`ポップアップ操作がタイムアウトしました: ${method}`)), { once: true }))]);
    } finally { device.session.off('Target.receivedMessageFromTarget', receive); }
  };
  const evalInPopup = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true })).result.value;
  const click = async (selector, text) => {
    const point = await until(() => evalInPopup(`(() => {
      const elements = [...document.querySelectorAll(${JSON.stringify(selector)})];
      const text = ${JSON.stringify(text ?? null)};
      const element = elements.find(node => (text === null || node.textContent.trim() === text) && !node.disabled && node.getClientRects().length);
      if (!element) return null;
      element.scrollIntoView({ block: 'nearest' });
      const box = element.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, button: 'left', clickCount: 1 };
    })()`), `ポップアップの操作対象が有効になりません: ${text ?? selector}`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  };
  device.popup = { targetId: popup.targetId, click };
  return device.popup;
}
const testExtension = await mkdtemp(path.join(tmpdir(), 'shirafuka-bridge-extension-'));
async function setup(label, useTls = false) {
  const tlsArgs = useTls ? tlsFixture.chromeArgs.map((arg) => automatic && arg.startsWith('--host-resolver-rules=') ? `${arg}, MAP bridge-fixture.test 127.0.0.1` : arg) : [];
  const launched = await chromium.launch({
    executablePath, channel: executablePath ? undefined : 'chromium', headless: false, timeout: 10000,
    ignoreDefaultArgs: ['--no-startup-window'],
    args: ['--enable-unsafe-extension-debugging', '--auto-confirm-for-tests=accept', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', `--disable-extensions-except=${testExtension}`, `--load-extension=${testExtension}`, ...tlsArgs, ...(automatic && !useTls ? [fixtureDns, '--no-proxy-server'] : [])]
  });
  browsers.push(launched);
  const session = await launched.newBrowserCDPSession();
  const { arguments: flags } = await session.send('Browser.getBrowserCommandLine');
  const profile = flags.find((flag) => flag.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  const port = await until(async () => (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/)[0], '一時ブラウザの検証用CDPポートが開きません。');
  const attached = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 6000 });
  browsers.push(attached);
  const [context] = attached.contexts();
  context.setDefaultTimeout(6000);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 6000 });
  const id = new URL(worker.url()).hostname;
  const page = context.pages()[0] ?? await context.newPage();
  await context.route('https://bridge-fixture.test/**', (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<title>${label}</title><h1>${label}の本文</h1><details><summary>詳細を見る</summary><p>詳しい説明</p></details><label>下書き<textarea id="draft"></textarea></label><div style="height:3000px"></div>` }));
  await page.goto(automatic ? `${fixtureOrigin}/${useTls ? 'away' : 'home'}` : `${fixtureOrigin}/`);
  const { targetInfos } = await session.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const target = targetInfos.find((entry) => entry.url === page.url());
  assert.ok(target, '共有候補のタブ対象が見つかりません。');
  const device = { context, id, page, session, worker, targetId: target.targetId, popupUrl: `chrome-extension://${id}/src/popup/popup.html` };
  const response = await fetch(`${admin}/admin/pair`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ label, extensionId: id }) });
  assert.equal(response.status, 200);
  const { code } = await response.json();
  // 接続設定は通常タブ。共有や操作承認はツールバーの実ポップアップで検証する。
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/src/popup/bridge-settings.html`);
  await settings.locator('#bridge-status').filter({ hasText: /^未接続$/ }).waitFor();
  if (useTls) await settings.locator('#bridge-endpoint').fill(tlsFixture.origin);
  if (!automatic) await settings.locator('#bridge-enable-on-pair').uncheck();
  await settings.locator('#bridge-code').fill(code);
  await settings.locator('#bridge-pair').click();
  await until(async () => {
    const listing = await fetch(`${admin}/admin/devices`, { headers: { Authorization: `Bearer ${token}` } });
    const { devices } = await listing.json();
    return devices.some((device) => device.label === label);
  }, `接続先の許可後にペアリング登録が完了しません: ${label}`).catch(async (error) => {
    const feedback = await settings.locator('#bridge-feedback').textContent();
    throw new Error(`${error.message} ${feedback ?? ''}`);
  });
  device.settings = settings;
  if (!automatic) {
    const sharingPopup = await openPopup(device);
    await sharingPopup.click('#bridge-share');
  }
  return device;
}
async function call(name, args = {}, expectError = false) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), expectError, `${name} の結果が想定と違います。`);
  const text = result.content[0].text;
  return expectError ? text : JSON.parse(text);
}
try {
  await cp(path.join(extensionPath, 'src'), path.join(testExtension, 'src'), { recursive: true });
  const endpointModule = path.join(testExtension, 'src/bridge/connection.js');
  await writeFile(endpointModule, (await readFile(endpointModule, 'utf8')).replaceAll(String(BROWSER_PORT), String(runtime.browserPort)));
  const manifest = JSON.parse(await readFile(path.join(extensionPath, 'manifest.json'), 'utf8'));
  // OS の権限ダイアログだけを省略。操作対象ページの権限は実際の activeTab で付与する。
  manifest.host_permissions.push('http://127.0.0.1/*', `https://${new URL(tlsFixture.origin).hostname}/*`);
  if (automatic) manifest.host_permissions.push('http://*/*', 'https://*/*');
  await writeFile(path.join(testExtension, 'manifest.json'), JSON.stringify(manifest));
  await client.connect(new StreamableHTTPClientTransport(new URL(`${admin}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } }));
  const home = await setup('自宅テスト');
  const away = await setup('手元テスト', true);
  if (automatic) {
    // ペアリング後に個別の有効化操作をせず、両端末が利用できることを確認する。
    const enabled = await until(async () => {
      const found = await call('list_browsers');
      return found.length === 2 && Object.fromEntries(found.map((device) => [device.label, device.device_id]));
    }, 'タブ利用が有効になりません。');
    const homeId = enabled['自宅テスト'];
    const awayId = enabled['手元テスト'];
    const fromList = (await call('list_tabs', { device_id: homeId })).tabs;
    assert.ok(fromList.every((item) => item.origin === fixtureOrigin), '拡張や内部ページは一覧に出さない');
    const existing = fromList.find((tab) => tab.title === '自宅テスト');
    assert.ok(existing);
    const old = await call('use_tab', { device_id: homeId, tab_id: existing.tabId });
    const groups = (device) => device.worker.evaluate(() => chrome.tabGroups.query({ title: 'DSH' }));
    await until(async () => (await groups(home)).some((group) => group.color === 'orange'), '選択したタブにオレンジ色のDSHグループが付きません。');
    assert.deepEqual(await groups(away), [], '未選択のブラウザに印を付けない');
    await until(async () => (await call('list_tabs', { device_id: homeId })).tabs.some((tab) => tab.title === '自宅テスト' && tab.lifecycle === 'ready' && tab.indicator?.group === 'created'), 'グループ作成結果を取得できません。');
    const snapshot = (await call('read_page', { share_id: old.share_id })).data;
    assert.equal(snapshot.title, '自宅テスト');
    assert.ok(snapshot.pageText.includes('自宅テストの本文'));
    assert.equal(await home.worker.evaluate(async () => (await chrome.tabs.query({active: true})).some(tab => tab.url?.endsWith('/home'))), false, '本文取得のために対象タブを前面に出さない');
    const summary = snapshot.elements.find(({ kind }) => kind === 'click');
    const draft = snapshot.elements.find(({ kind }) => kind === 'fill');
    assert.equal((await call('click_element', { share_id: old.share_id, element_id: summary.id })).status, 'clicked');
    assert.equal((await call('fill_draft', { share_id: old.share_id, element_id: draft.id, text: '自動下書き' })).status, 'filled');
    assert.equal(await home.page.locator('#draft').inputValue(), '自動下書き');
    assert.equal(await home.page.locator('details').getAttribute('open'), '');
    await call('use_tab', { device_id: awayId, tab_id: existing.tabId }, true);
    const settings = await call('list_tabs', { device_id: awayId });
    assert.ok(settings.tabs.some((tab) => tab.title === '手元テスト'));
    const url = `${fixtureOrigin}/new?not_for_listing=example`;
    const opened = await call('open_tab', { device_id: awayId, url });
    assert.equal(opened.origin, fixtureOrigin);
    assert.equal(opened.title, '手元テスト', '新規タブがテストページの本文をロードしていません。');
    const newTab = await call('use_tab', { device_id: awayId, tab_id: opened.tabId });
    assert.equal((await call('read_page', { share_id: newTab.share_id })).data.title, '手元テスト');
    const actual = await until(() => away.context.pages().find((page) => page.url() === url), '新規タブが開いていません。');
    assert.equal(await actual.title(), '手元テスト');
    await actual.evaluate(() => history.pushState({}, '', '/changed'));
    await call('use_tab', { device_id: awayId, tab_id: opened.tabId }, true);
    await call('read_page', { share_id: newTab.share_id }, true);
    await away.worker.evaluate(async (origin) => {
      const [tab] = (await chrome.tabs.query({ active: false })).filter((entry) => entry.url === `${origin}/changed`);
      if (!tab) throw new Error('休止テスト用の背景タブがありません。');
      await chrome.tabs.discard(tab.id);
    }, fixtureOrigin);
    const retired = (await call('list_tabs', { device_id: awayId })).tabs.find((tab) => tab.lifecycle === 'discarded');
    assert.ok(retired, '休止タブを診断一覧から除外しない');
    assert.equal(retired.tabId, null, '休止タブへ操作IDを発行しない');
    const classroomOrigin = 'https://classroom.google.com';
    await away.context.route(`${classroomOrigin}/**`, (route) => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Classroomテスト</title><a href="/c/course/a/task/details?authuser=school%40example.test&amp;usp=fixture">第08回の振り返り</a><a href="https://example.com/c/course/a/task/details">外部リンク</a>' }));
    const classroomFixture = await away.context.newPage();
    await classroomFixture.goto(`${classroomOrigin}/u/1/h`);
    assert.equal(await classroomFixture.title(), 'Classroomテスト');
    await away.settings.bringToFront();
    const classroomTab = (await call('list_tabs', { device_id: awayId })).tabs.find((tab) => tab.title === 'Classroomテスト');
    assert.ok(classroomTab);
    assert.equal(classroomTab.active, false);
    const classroomShare = await call('use_tab', { device_id: awayId, tab_id: classroomTab.tabId });
    const classroomPage = (await call('read_page', { share_id: classroomShare.share_id })).data;
    assert.equal(classroomPage.elements.length, 1, '外部リンクは候補に出さない');
    assert.equal(classroomPage.elements[0].url, `${classroomOrigin}/c/course/a/task/details`, 'MCPに課題URLだけを渡す');
    await home.settings.locator('label[for="bridge-tab-control"]').click();
    await until(async () => !(await call('list_browsers')).some((row) => row.device_id === homeId), 'OFFにしたブラウザが一覧に残りました。');
    await call('list_tabs', { device_id: homeId }, true);
    await call('read_page', { share_id: old.share_id }, true);
    await until(async () => (await groups(home)).length === 0, '共有の終了後もDSHのグループが残っています。');
    assert.ok(await home.context.pages().includes(home.page));
    console.log('実 Chromium の2プロファイルで明示ON/OFF、既存・新規タブ、端末境界、遷移後の古いIDの拒否を確認しました。');
  } else {
    const ids = await until(async () => {
      const shares = await call('list_shared_pages');
      return shares.length === 2 && Object.fromEntries(shares.map((entry) => [entry.label, entry.share_id]));
    }, '2端末の共有が一覧に表示されません。');
    const homeId = ids['自宅テスト'];
    const awayId = ids['手元テスト'];
    assert.notEqual(homeId, awayId);
    const first = await call('read_page', { share_id: homeId });
    assert.equal(first.data.title, '自宅テスト');
    assert.equal((await call('read_page', { share_id: awayId })).data.title, '手元テスト');
    assert.equal((await call('scroll_page', { share_id: awayId, direction: 'down' })).status, 'scrolled');
    assert.ok(await away.page.evaluate(() => scrollY > 0));
    assert.equal(await home.page.evaluate(() => scrollY), 0);
    const summary = first.data.elements.find(({ kind }) => kind === 'click');
    const modify = call('click_element', { share_id: homeId, element_id: summary.id });
    const homePopup = await openPopup(home);
    await homePopup.click('#bridge-approval button', 'この操作だけ承認');
    assert.equal((await modify).status, 'clicked');
    assert.equal(await home.page.locator('details').getAttribute('open'), '');
    const draft = (await call('read_page', { share_id: homeId })).data.elements.find(({ kind }) => kind === 'fill');
    const denied = call('fill_draft', { share_id: homeId, element_id: draft.id, text: '拒否する下書き' }, true);
    await homePopup.click('#bridge-approval button', '拒否');
    await denied;
    assert.equal(await home.page.locator('#draft').inputValue(), '');
    const fill = call('fill_draft', { share_id: homeId, element_id: draft.id, text: '承認した下書き' });
    await homePopup.click('#bridge-approval button', 'この操作だけ承認');
    assert.equal((await fill).status, 'filled');
    assert.equal(await home.page.locator('#draft').inputValue(), '承認した下書き');
    await away.page.evaluate(() => history.pushState(null, '', '/other'));
    await until(async () => (await call('list_shared_pages')).length === 1, '遷移後も共有リストに残っています。');
    await call('read_page', { share_id: awayId }, true);
    await homePopup.click('#bridge-stop');
    await until(async () => (await call('list_shared_pages')).length === 0, '停止後も共有リストに残っています。');
    console.log('実 Chromium の2プロファイルで共有・対象切り替え・承認・拒否・遷移失効・停止を確認しました。');
  }
} finally {
  for (const browser of browsers.reverse()) await browser.close().catch(() => {});
  await client.close();
  await tlsFixture.close();
  await runtime.close();
  if (fixture) await new Promise((resolve) => fixture.close(resolve));
  await rm(testExtension, { recursive: true, force: true, maxRetries: 3 });
}
