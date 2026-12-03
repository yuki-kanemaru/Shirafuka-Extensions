// Archの一時コピー専用。ブラウザのCDPはPlaywrightの専用パイプだけを使う。
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { getEndpoint } from '../../src/bridge/connection.js';

const extensionPath = fileURLToPath(new URL('../../', import.meta.url));
const title = 'Arch実機テスト';
const uiTimeout = 12000;
delete process.env.DEBUG;
delete process.env.PWDEBUG;
async function until(test) {
  const signal = AbortSignal.timeout(uiTimeout);
  for (;;) {
    signal.throwIfAborted();
    const result = await test();
    if (result) return result;
    await delay(100, undefined, { signal });
  }
}
function emit(event) { process.stdout.write(`${JSON.stringify(event)}\n`); }
async function nextMessage(lines) {
  const { done, value } = await lines.next();
  if (done || value.length > 2048) throw new Error();
  return JSON.parse(value);
}
function findTarget(root, type, url) {
  return until(async () => {
    const { targetInfos } = await root.send('Target.getTargets', { filter: [{ type }] });
    return targetInfos.find((item) => typeof url === 'string' ? item.url === url : url.test(item.url));
  });
}
async function connectPage(root, targetId) {
  const { sessionId } = await root.send('Target.attachToTarget', { targetId });
  let nextId = 0;
  async function send(method, params) {
    const id = ++nextId;
    let receive, timer;
    const reply = new Promise((resolve, reject) => {
      receive = (event) => {
        if (event.sessionId !== sessionId) return;
        const data = JSON.parse(event.message);
        if (data.id !== id) return;
        if (data.error) reject(new Error());
        else resolve(data.result);
      };
      root.on('Target.receivedMessageFromTarget', receive);
      timer = setTimeout(() => reject(new Error()), uiTimeout);
    });
    try {
      const [, result] = await Promise.all([root.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }), reply]);
      return result;
    } finally {
      clearTimeout(timer);
      root.off('Target.receivedMessageFromTarget', receive);
    }
  }
  async function evaluate(expression) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true });
    if (exceptionDetails) throw new Error();
    return result.value;
  }
  async function click(selector) {
    const coords = await until(() => evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled || !el.getClientRects().length) return null;
      el.scrollIntoView({block:'nearest'});
      const box = el.getBoundingClientRect();
      return {x:box.x+box.width/2,y:box.y+box.height/2,button:'left',clickCount:1};
    })()`));
    await send('Input.dispatchMouseEvent', { type:'mousePressed', ...coords });
    await send('Input.dispatchMouseEvent', { type:'mouseReleased', ...coords });
  }
  async function fill(selector, text) {
    // テスト用設定ページに限定して入力変更を起こす。ペアリングの確定は実クリック。
    const ok = await evaluate(`(() => {
      const el=document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      el.value=${JSON.stringify(text)};
      el.dispatchEvent(new Event('input',{bubbles:true}));
      return true;
    })()`);
    if (!ok) throw new Error();
  }
  return { evaluate, click, fill };
}
async function openPopup(root, tab, id) {
  const url = `chrome-extension://${id}/src/popup/popup.html`;
  const { targetInfos } = await root.send('Target.getTargets', { filter: [{ type: 'page' }] });
  let popup = targetInfos.find((item) => item.url === url);
  if (!popup) {
    await root.send('Target.activateTarget', { targetId: tab.targetId });
    await root.send('Extensions.triggerAction', { id, targetId: tab.targetId });
    popup = await findTarget(root, 'page', url);
  }
  return connectPage(root, popup.targetId);
}
let stage = '引数の接続先または一時コピーを確認してください。';
let input, browser, fixture;
try {
  const { origin, permission } = getEndpoint(process.argv[2]);
  const manifest = JSON.parse(await readFile(new URL('../../manifest.json', import.meta.url), 'utf8'));
  if (!origin.startsWith('https://') || !manifest.host_permissions?.includes(permission) || !manifest.permissions?.includes('activeTab') || manifest.permissions?.includes('tabs')) throw new Error();
  if ([...manifest.host_permissions, ...manifest.content_scripts.flatMap((entry) => entry.matches)].some((p) => /^(<all_urls>|[:*a-z]+:\/\/(?:127\.0\.0\.1|localhost|\*)\/)/.test(p))) throw new Error();
  const { chromium } = createRequire(process.env.PLAYWRIGHT_MODULE_PATH)('playwright');
  fixture = createServer((req, res) => {
    if (req.url !== '/') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type':'text/html; charset=utf-8' }).end(`<!doctype html><html lang="ja"><title>${title}</title><h1>${title}の本文</h1><div style="height:4000px"></div></html>`);
  }).listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  stage = '一時ブラウザを起動できません。';
  const executablePath = process.env.CHROMIUM_PATH;
  browser = await chromium.launch({ executablePath, channel: executablePath ? undefined : 'chromium', headless:false, timeout:uiTimeout, ignoreDefaultArgs:['--no-startup-window'],
    args:['--enable-unsafe-extension-debugging',`--disable-extensions-except=${extensionPath}`,`--load-extension=${extensionPath}`] });
  const root = await browser.newBrowserCDPSession();
  stage = '拡張のワーカーまたはテストタブを認識できません。';
  await root.send('Target.createTarget', { url });
  const worker = await findTarget(root, 'service_worker', /^chrome-extension:\/\/[a-p]{32}\/src\/bridge\/worker\.js$/);
  const id = new URL(worker.url).hostname;
  const tab = await findTarget(root, 'tab', url);
  const page = await connectPage(root, (await findTarget(root, 'page', url)).targetId);
  if (await page.evaluate('document.title') !== title || await page.evaluate('scrollY') !== 0) throw new Error();
  stage = 'Vivaldiのツールバー操作をCDPから呼べません。';
  const popup = await openPopup(root, tab, id);
  input = createInterface({ input:process.stdin, crlfDelay:Infinity, terminal:false });
  const lines = input[Symbol.asyncIterator]();
  emit({kind:'pair',extensionId:id});
  const pair = await nextMessage(lines);
  if (pair.endpoint !== origin || !/^[A-Za-z0-9_-]{22}$/.test(pair.code)) throw new Error();
  stage = '一時設定画面でペアリングできません。';
  await popup.click('#bridge-open-settings');
  const settingsTarget = await findTarget(root, 'page', `chrome-extension://${id}/src/popup/bridge-settings.html`);
  const settings = await connectPage(root, settingsTarget.targetId);
  await until(() => settings.evaluate(`document.querySelector('#bridge-status')?.textContent === '未接続'`));
  await settings.click('#bridge-enable-on-pair');
  await settings.fill('#bridge-endpoint', origin);
  await settings.fill('#bridge-code', pair.code);
  await settings.click('#bridge-pair');
  await until(() => settings.evaluate(`document.querySelector('#bridge-status')?.textContent.startsWith('接続中：')`));
  await root.send('Target.closeTarget', { targetId:settingsTarget.targetId });
  stage = 'テストタブの共有開始を確認できません。';
  const sharing = await openPopup(root, tab, id);
  await sharing.click('#bridge-share');
  await until(() => sharing.evaluate(`document.querySelector('#bridge-target')?.textContent.startsWith('共有中（')`));
  emit({kind:'shared'});
  stage = 'テストタブのスクロールを確認できません。';
  if ((await nextMessage(lines)).kind !== 'checked') throw new Error();
  await until(() => page.evaluate('scrollY > 0'));
  stage = 'テストタブの共有停止を確認できません。';
  await sharing.click('#bridge-stop');
  await until(() => sharing.evaluate(`document.querySelector('#bridge-feedback')?.textContent === '共有停止を確認しました。' && document.querySelector('#bridge-stop')?.hidden === true`));
  emit({kind:'stopped'});
} catch {
  // 操作ライブラリのエラーにはコードが入る場合があるので、段階名だけを出す。
  process.stderr.write(`Arch実機テスト失敗: ${stage}\n`);
  process.exitCode = 1;
} finally {
  input?.close();
  process.stdin.pause();
  await browser?.close().catch(() => { process.exitCode = 1; });
  fixture?.close();
}
