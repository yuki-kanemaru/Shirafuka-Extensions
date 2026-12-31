// MTG録音（試作）の通し確認：一時プロファイルの Chromium に拡張を読み込み、
// 発振音を鳴らすテスト用タブ（相手側）とフェイクマイク（自分）を録音して、中継にチャンクが保存されるか確認する。
// 実行: node tests/browser/mtg-e2e.mjs   （約40秒。個人のプロファイルには触れない）
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, readdirSync } from 'node:fs';
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { BROWSER_PORT, startRelay } from '../../browser-relay/relay.js';

const bases = [process.env.PLAYWRIGHT_MODULE_PATH, import.meta.url,
  path.join(homedir(), 'Documents', 'Program', 'codex-web-debug-tools', 'package.json')].filter(Boolean);
let chromium;
for (const base of bases) {
  try { ({ chromium } = createRequire(base)('playwright')); break; } catch { /* 次の候補 */ }
}
if (!chromium) throw new Error('Playwright が見つかりません。PLAYWRIGHT_MODULE_PATH を確認してください。');
const browserRoot = path.join(process.env.LOCALAPPDATA ?? '', 'ms-playwright');
const executablePath = process.env.CHROMIUM_PATH ?? (existsSync(browserRoot) ? readdirSync(browserRoot)
  .filter((name) => /^chromium-\d+$/.test(name)).sort((a, b) => Number(b.split('-')[1]) - Number(a.split('-')[1]))
  .map((name) => path.join(browserRoot, name, 'chrome-win64', 'chrome.exe')).find(existsSync) : undefined);
const extensionPath = fileURLToPath(new URL('../../', import.meta.url));
const recordSeconds = Number(process.env.MTG_E2E_SECONDS ?? 28);
const token = randomBytes(32).toString('base64url');
const mcpToken = randomBytes(32).toString('base64url');
const stateHome = await mkdtemp(path.join(tmpdir(), 'shirafuka-mtg-state-'));
const runtime = await startRelay({ stateHome, token, mcpToken, browserPort: 0, privatePort: 0 });
const admin = `http://127.0.0.1:${runtime.privatePort}`;
// 相手側の声の代わりに 440Hz を鳴らし続けるページ。
const fixture = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<title>テストMTG</title><h1>テストMTG</h1><script>
    const ctx = new AudioContext(); const osc = ctx.createOscillator(); const gain = ctx.createGain();
    gain.gain.value = 0.3; osc.frequency.value = 440; osc.connect(gain).connect(ctx.destination); osc.start();
    addEventListener('click', () => ctx.resume());
    setInterval(() => { document.title = 'テストMTG ' + ctx.state; }, 500);
  </script>`);
});
fixture.listen(0, '127.0.0.1');
await once(fixture, 'listening');
const fixtureUrl = `http://127.0.0.1:${fixture.address().port}/meeting`;
const testExtension = await mkdtemp(path.join(tmpdir(), 'shirafuka-mtg-extension-'));
const browsers = [];

async function until(callback, message, ms = 8000) {
  const expires = Date.now() + ms;
  do {
    const result = await callback();
    if (result) return result;
    await delay(150);
  } while (Date.now() < expires);
  throw new Error(message);
}

// Chrome はツールバーのポップアップを Playwright の Page として公開しないため、CDP で直接操作する。
async function popupDriver(session, popupTarget) {
  const { sessionId } = await session.send('Target.attachToTarget', { targetId: popupTarget.targetId });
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
      session.on('Target.receivedMessageFromTarget', receive);
    });
    try {
      await session.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) });
      return await Promise.race([reply, delay(8000).then(() => { throw new Error(`ポップアップ操作がタイムアウトしました: ${method}`); })]);
    } finally { session.off('Target.receivedMessageFromTarget', receive); }
  };
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result.value;
  const click = async (selector) => {
    const point = await until(() => evaluate(`(() => {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element || element.disabled || element.hidden || !element.getClientRects().length) return null;
      element.scrollIntoView({ block: 'nearest' });
      const box = element.getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2, button: 'left', clickCount: 1 };
    })()`), `ポップアップの操作対象が有効になりません: ${selector}`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
  };
  return { evaluate, click };
}

let failed = false;
try {
  await cp(path.join(extensionPath, 'src'), path.join(testExtension, 'src'), { recursive: true });
  const endpointModule = path.join(testExtension, 'src/bridge/connection.js');
  await writeFile(endpointModule, (await readFile(endpointModule, 'utf8')).replaceAll(String(BROWSER_PORT), String(runtime.browserPort)));
  const manifest = JSON.parse(await readFile(path.join(extensionPath, 'manifest.json'), 'utf8'));
  manifest.host_permissions.push('http://127.0.0.1/*');
  await writeFile(path.join(testExtension, 'manifest.json'), JSON.stringify(manifest));
  await cp(path.join(extensionPath, 'rules'), path.join(testExtension, 'rules'), { recursive: true });

  // 自動操作下では tabCapture が拒否されるため、テスト用の許可フラグを付ける（Chromium の unpacked 拡張ID規則で事前計算）。
  const { createHash } = await import('node:crypto');
  const expectedId = [...createHash('sha256').update(Buffer.from(path.resolve(testExtension), 'utf16le')).digest('hex').slice(0, 32)].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
  const launched = await chromium.launch({
    executablePath, channel: executablePath ? undefined : 'chromium', headless: false, timeout: 15000,
    ignoreDefaultArgs: ['--no-startup-window', '--mute-audio'],
    args: ['--enable-unsafe-extension-debugging', '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      ...(process.env.MTG_E2E_NO_FAKE_DEVICE ? [] : ['--use-fake-device-for-media-stream']), '--autoplay-policy=no-user-gesture-required', `--allowlisted-extension-id=${expectedId}`, '--auto-accept-this-tab-capture', '--auto-accept-camera-and-microphone-capture',
      `--disable-extensions-except=${testExtension}`, `--load-extension=${testExtension}`]
  });
  browsers.push(launched);
  const session = await launched.newBrowserCDPSession();
  const { arguments: flags } = await session.send('Browser.getBrowserCommandLine');
  const profile = flags.find((flag) => flag.startsWith('--user-data-dir=')).slice('--user-data-dir='.length);
  const port = await until(async () => (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split(/\r?\n/)[0], 'CDPポートが開きません。');
  const attached = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 8000 });
  browsers.push(attached);
  const [context] = attached.contexts();
  context.setDefaultTimeout(8000);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker', { timeout: 8000 });
  const id = new URL(worker.url()).hostname;
  if (id !== expectedId) console.warn('拡張IDの事前計算が一致しません（tabCapture 許可フラグが効かない可能性）。');

  // 1) mtg スコープ付きでペアリングし、接続設定ページで交換する。
  const issued = await fetch(`${admin}/admin/pair`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'MTG通し確認', extensionId: id, scopes: ['bridge', 'mtg'] }) });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  const settings = await context.newPage();
  await settings.goto(`chrome-extension://${id}/src/popup/bridge-settings.html`);
  await settings.locator('#bridge-status').filter({ hasText: /^未ペアリング$/ }).waitFor();
  await settings.locator('#bridge-code').fill(code);
  await settings.locator('#bridge-pair').click();
  await until(async () => (await (await fetch(`${admin}/admin/devices`, { headers: { Authorization: `Bearer ${token}` } })).json()).devices.length === 1, 'ペアリングが完了しません。');
  await settings.locator('#bridge-status').filter({ hasText: /^ペアリング済み：.*（MTG通し確認）$/ }).waitFor();
  await settings.locator('#bridge-reachability').filter({ hasText: '中継に到達できます。' }).waitFor();
  if (process.env.MTG_E2E_SHOT) await settings.screenshot({ path: process.env.MTG_E2E_SHOT, fullPage: true });

  // 2) 機能フラグを有効化し、拡張オリジンへマイクを許可する（実機ではマイク許可ページのボタンで行う操作）。
  await settings.evaluate(async () => {
    const key = 'shirafuka.features';
    const current = (await chrome.storage.sync.get(key))[key] ?? {};
    await chrome.storage.sync.set({ [key]: { ...current, mtgListen: true } });
  });
  // --use-fake-ui-for-media-stream はタブ音声の取得を NotFoundError にするため使わない。
  // 許可ダイアログの代わりに、永続するコンテンツ設定として CDP で拡張オリジンへマイクを許可する。
  await session.send('Browser.setPermission', { origin: `chrome-extension://${id}`, permission: { name: 'microphone' }, setting: 'granted' });
  const micPage = await context.newPage();
  await micPage.goto(`chrome-extension://${id}/src/mtg/mic-permission.html`);
  await micPage.locator('#mic-status').filter({ hasNotText: '確認中' }).waitFor();
  if (await micPage.locator('#mic-request').isEnabled()) await micPage.locator('#mic-request').click();
  await micPage.locator('#mic-status').filter({ hasText: '許可済み' }).waitFor();
  // 拡張ページで実際にマイクを開けることも確認する（実機の許可ボタンと同じ呼び出し）。
  const micProbe = await micPage.evaluate(async () => {
    try { const s = await navigator.mediaDevices.getUserMedia({ audio: true }); s.getTracks().forEach((t) => t.stop()); return 'ok'; }
    catch (e) { return e.name; }
  });
  console.log(`拡張ページのマイク取得: ${micProbe}`);

  await micPage.close();
  await settings.close();

  // 3) テスト用MTGタブを前面にしてツールバーのポップアップから開始する。
  const page = context.pages().find((p) => p.url() === 'about:blank') ?? await context.newPage();
  await page.goto(fixtureUrl);
  await page.click('h1');
  await page.bringToFront();
  const { targetInfos } = await session.send('Target.getTargets', { filter: [{ type: 'tab' }] });
  const tabTarget = targetInfos.find((entry) => entry.url === page.url());
  assert.ok(tabTarget, 'テスト用タブが見つかりません。');
  const popupUrl = `chrome-extension://${id}/src/popup/popup.html`;
  await session.send('Extensions.triggerAction', { id, targetId: tabTarget.targetId });
  const popupTarget = await until(async () => (await session.send('Target.getTargets', { filter: [{ type: 'page' }] })).targetInfos.find((entry) => entry.url === popupUrl), 'ポップアップが開きません。');
  const popup = await popupDriver(session, popupTarget);
  await until(() => popup.evaluate(`!document.getElementById('mtg-panel').hidden`), 'MTGパネルが表示されません。');
  await popup.click('#mtg-start');
  const status = await until(() => popup.evaluate(`(() => { const t = document.getElementById('mtg-status').textContent; const f = document.getElementById('mtg-feedback').textContent; return t.startsWith('録音中') ? t : (f && f !== '開始しています…' ? 'ERR:' + f : null); })()`), '録音が始まりません。', 15000);
  assert.ok(!status.startsWith('ERR:'), status);
  const target = await popup.evaluate(`document.getElementById('mtg-target').textContent`);
  assert.match(target, /テストMTG/);
  console.log(`開始: ${status} / ${target}`);

  // タブ音声の再生戻し（AudioContext → destination）は自動では聞き取れないため、手動確認手順で扱う。
  await delay(recordSeconds * 1000);
  const mid = await popup.evaluate(`document.getElementById('mtg-status').textContent`);
  const micLine = await popup.evaluate(`document.getElementById('mtg-mic').textContent`);
  console.log(`録音中の表示: ${mid} / ${micLine}`);

  // 4) 停止。offscreen が閉じ、ストリームが止まることを確認。
  await popup.click('#mtg-stop');
  await until(() => popup.evaluate(`document.getElementById('mtg-status').textContent.startsWith('未録音')`), '停止表示になりません。', 15000);
  const offscreenLeft = (await session.send('Target.getTargets')).targetInfos.some((entry) => entry.url.endsWith('/src/mtg/offscreen.html'));
  assert.equal(offscreenLeft, false, 'offscreen document が残っています。');

  // 5) 保存されたチャンクを確認・単体デコード。
  const mtgHome = path.join(stateHome, 'mtg');
  const [folder] = await readdir(mtgHome);
  const dir = path.join(mtgHome, folder);
  const meta = JSON.parse(await readFile(path.join(dir, 'session.json'), 'utf8'));
  console.log(`保存: ${meta.chunks.map((c) => `${c.speaker}/${c.seq}(${c.durationMs}ms)`).join(', ')} 終了理由=${meta.endReason}`);
  assert.equal(meta.endReason, 'user_stopped');
  const other = meta.chunks.filter((c) => c.speaker === 'other');
  const self = meta.chunks.filter((c) => c.speaker === 'self');
  assert.ok(other.length >= 1, '相手側（タブ音声）のチャンクが保存されていません。');
  assert.ok(self.length >= 1, '自分側（マイク）のチャンクが保存されていません。');
  assert.deepEqual(other.map((c) => c.seq), other.map((_, i) => i));
  if (recordSeconds >= 26) assert.ok(other.some((c) => c.durationMs === 25000), '25秒の完全なチャンクがありません。');
  for (const chunk of meta.chunks) {
    const file = path.join(dir, chunk.file);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels', '-of', 'json', file], { encoding: 'utf8' }));
    assert.deepEqual(probe.streams[0], { codec_name: 'pcm_s16le', sample_rate: '16000', channels: 1 });
  }
  // タブ音声が無音でない（440Hzが録れている）ことを確認。
  const pcm = (await readFile(path.join(dir, other[0].file))).subarray(44);
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += Math.abs(pcm.readInt16LE(i));
  const meanAbs = sum / (pcm.length / 2);
  console.log(`相手側チャンク: ${other.length}件、自分側チャンク: ${self.length}件、相手側の平均振幅=${meanAbs.toFixed(0)}`);
  assert.ok(meanAbs > 300, 'タブ音声がほぼ無音です。');

  // 6) 再開始してから対象タブを閉じると、自動で終了し offscreen も閉じる。
  const closingTab = await context.newPage();
  await closingTab.goto(`${fixtureUrl}?close`);
  await closingTab.click('h1');
  await closingTab.bringToFront();
  const closingTarget = (await session.send('Target.getTargets', { filter: [{ type: 'tab' }] })).targetInfos.find((entry) => entry.url === closingTab.url());
  // 前のポップアップはタブ切り替えで閉じている。新しいポップアップの対象を待つ。
  await until(async () => !(await session.send('Target.getTargets', { filter: [{ type: 'page' }] })).targetInfos.some((entry) => entry.targetId === popupTarget.targetId), '前のポップアップが閉じません。');
  await session.send('Extensions.triggerAction', { id, targetId: closingTarget.targetId });
  const popup2Target = await until(async () => (await session.send('Target.getTargets', { filter: [{ type: 'page' }] })).targetInfos.find((entry) => entry.url === popupUrl && entry.targetId !== popupTarget.targetId), '2回目のポップアップが開きません。');
  const popup2 = await popupDriver(session, popup2Target);
  await popup2.click('#mtg-start');
  await until(() => popup2.evaluate(`document.getElementById('mtg-status').textContent.startsWith('録音中')`), '2回目の録音が始まりません。', 15000);
  await closingTab.close();
  await until(async () => !(await session.send('Target.getTargets')).targetInfos.some((entry) => entry.url.endsWith('/src/mtg/offscreen.html')), 'タブを閉じても offscreen が残っています。', 10000);
  const folders = (await readdir(mtgHome)).sort();
  assert.equal(folders.length, 2);
  const second = await until(async () => {
    const value = JSON.parse(await readFile(path.join(mtgHome, folders[1], 'session.json'), 'utf8'));
    return value.endReason ? value : null;
  }, '2回目のセッションが終了しません。');
  assert.equal(second.endReason, 'tab_closed');
  console.log(`タブを閉じたときの終了理由: ${second.endReason}`);
  console.log('MTG通し確認: 成功');
} catch (error) {
  failed = true;
  console.error(`MTG通し確認: 失敗 — ${error.message}`);
} finally {
  for (const browser of browsers.reverse()) await browser.close().catch(() => {});
  fixture.close();
  await runtime.close();
  await rm(testExtension, { recursive: true, force: true }).catch(() => {});
  if (!process.env.MTG_E2E_KEEP) await rm(stateHome, { recursive: true, force: true }).catch(() => {});
  else console.log(`保存先を残しました: ${stateHome}`);
  process.exitCode = failed ? 1 : 0;
}
