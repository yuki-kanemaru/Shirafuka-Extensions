// 実機検証専用。実行前に本人が一時 Serve と arch-laptop の利用を承認していること。
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startRelay } from '../../browser-relay/relay.js';
import { Client } from '../../browser-relay/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StreamableHTTPClientTransport } from '../../browser-relay/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js';

const [authority, confirmation, browserPath = 'playwright-chromium'] = process.argv.slice(2);
assert.match(authority ?? '', /^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:11443$/);
assert.equal(confirmation, '--approved-temporary-serve');
const usePlaywrightChromium = browserPath === 'playwright-chromium';
if (!usePlaywrightChromium) assert.match(browserPath, /^\/[-a-zA-Z0-9_/.]+$/);
const endpoint = `https://${authority}`;
const upstream = 'http://127.0.0.1:52863';
const cwd = fileURLToPath(new URL('../../', import.meta.url));
const sshArgs = ['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=5','-o','ClearAllForwardings=yes','-o','ForwardAgent=no','arch-laptop'];
const shell = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const run = (exe, args, options = {}) => spawnSync(exe, args, { cwd, timeout: 10000, windowsHide: true, encoding: 'utf8', ...options });
const where = run('ssh', [...sshArgs, 'whoami && uname -n']);
assert.equal(where.status, 0, 'SSH の接続照合に失敗しました。');
assert.equal(where.stdout.trim().replace(/\r/g, ''), 'shirafuka\narchlinux');
function status() {
  const result = run('tailscale', ['serve', 'status', '--json']);
  assert.equal(result.status, 0, 'Tailscale Serve の状態を確認できません。');
  return JSON.parse(result.stdout);
}
const before = status();
const matchesPort = (cfg) => Boolean(cfg?.TCP?.['11443'] || cfg?.Web?.[authority] || cfg?.AllowFunnel?.[authority]);
const nested = (cfg) => [cfg, ...Object.values(cfg?.Foreground ?? {}).flatMap(nested)];
assert.ok(nested(before).every((cfg) => !matchesPort(cfg)), '既存の11443があるため変更しません。');
const packageData = run('tar', ['-czf','-','manifest.json','package.json','src','tests/browser/bridge-arch-client.mjs'], { encoding: 'buffer', maxBuffer: 4 * 1024 * 1024 });
assert.equal(packageData.status, 0, '一時テスト用のアーカイブを作れません。');
const prepare = `set -eu
umask 077
root=$(mktemp -d /tmp/shirafuka-bridge-arch.XXXXXXXX)
trap 'rm -rf -- "$root"' EXIT
cd "$root"
tar -xzf -
node -e 'const fs=require("node:fs"); const file="manifest.json"; const p=JSON.parse(fs.readFileSync(file,"utf8")); p.host_permissions.push("https://"+process.argv[1]+"/*"); fs.writeFileSync(file,JSON.stringify(p));' ${shell(new URL(endpoint).hostname)}
if ! npm --cache "$root/npm-cache" --no-audit --no-fund --ignore-scripts install --prefix "$root" playwright@1.65.2 </dev/null >"$root/npm.log" 2>&1; then printf 'Playwright dependency installation failed.\\n' >&2; exit 1; fi
${usePlaywrightChromium ? `if ! PLAYWRIGHT_BROWSERS_PATH="$root/browsers" node "$root/node_modules/playwright/cli.js" install chromium --no-shell </dev/null >"$root/chromium.log" 2>&1; then printf 'Chromium fixture installation failed.\\n' >&2; exit 1; fi` : ''}
printf '%s\\n' "$root"
trap - EXIT`;
const prepared = run('ssh', [...sshArgs, prepare], { input: packageData.stdout, timeout: 120000 });
assert.equal(prepared.status, 0, `Arch の一時テスト環境を準備できません: ${prepared.stderr?.trim() ?? ''}`);
const root = prepared.stdout.trim();
assert.match(root, /^\/tmp\/shirafuka-bridge-arch\.[A-Za-z0-9]{8}$/);
const token = randomBytes(32).toString('base64url');
const mcpToken = randomBytes(32).toString('base64url');
let relay, serve, remote, client;
let stage = 'local_relay';
let serveOutput = '';
async function until(check, message, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await check();
    if (value) return value;
    await delay(250);
  }
  throw new Error(message);
}
async function tool(name, args = {}, expectError = false) {
  const result = await client.callTool({ name, arguments: args });
  assert.equal(Boolean(result.isError), expectError, `MCP ${name} の結果が想定と違います。`);
  return expectError ? null : JSON.parse(result.content[0].text);
}
try {
  relay = await startRelay({ token, mcpToken, host: authority, memory: true });
  client = new Client({ name: 'shirafuka-arch-acceptance', version: '1.0.0' });
  const owner = `http://127.0.0.1:${relay.privatePort}`;
  await client.connect(new StreamableHTTPClientTransport(new URL(`${owner}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } }));
  stage = 'start_temporary_serve';
  // CLIセッションの生存中だけ公開する。
  serve = spawn('tailscale', ['serve','--https=11443',upstream], { cwd, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  serve.on('error', () => {});
  for (const out of [serve.stdout, serve.stderr]) out.on('data', (chunk) => { serveOutput = `${serveOutput}${chunk}`.slice(-2000); });
  await until(() => nested(status()).some(({ Web }) => Web?.[authority]?.Handlers?.['/']?.Proxy === upstream), '一時 Serve を確認できません。');
  assert.ok(nested(status()).every((cfg) => !cfg.AllowFunnel?.[authority]), 'Funnelが有効なため中止しました。');
  stage = 'tailnet_tls_health';
  // 中継が同一Nodeプロセスで待機しているため、検査コマンドは非同期で走らせる。
  const exec = promisify(execFile);
  const health = await exec('ssh', [...sshArgs, `curl -4 --noproxy '*' --http1.1 --silent --show-error --connect-timeout 6 --max-time 12 --output /dev/null --write-out '%{http_code} %{ssl_verify_result}' ${shell(endpoint + '/pair')}`], { cwd, windowsHide: true, timeout: 22000 }).catch(async (error) => {
    const local = await exec('curl.exe', ['--silent','--show-error','--connect-timeout','4','--max-time','6','--output','NUL','--write-out','%{http_code} %{ssl_verify_result}', endpoint + '/pair'], { cwd, windowsHide: true, timeout: 9000 }).catch((failure) => failure);
    throw new Error(`Archから一時HTTPS中継に到達できません（ssh=${error.code}, Arch=${error.stdout?.trim()}, ${error.stderr?.trim()} / Windows=${local.code ?? 0}, ${local.stdout?.trim()}, ${local.stderr?.trim()}）。`);
  });
  assert.equal(health.stdout.trim(), '403 0', 'TLS検証成功かつ認証なしの通信拒否を確認できません。');
  console.log('Archから既存DNSで一時Serveへ到達し、TLS証明書の検証と未認証拒否を確認しました。');
  stage = 'arch_browser';
  const command = `set -eu; cd ${shell(root)}; export DISPLAY=:0; export WAYLAND_DISPLAY=wayland-1; ${usePlaywrightChromium ? `unset CHROMIUM_PATH; export PLAYWRIGHT_BROWSERS_PATH=${shell(root + '/browsers')}` : `export CHROMIUM_PATH=${shell(browserPath)}`}; export PLAYWRIGHT_MODULE_PATH=${shell(root + '/package.json')}; timeout --kill-after=5s 110s node tests/browser/bridge-arch-client.mjs ${shell(endpoint)}`;
  remote = spawn('ssh', [...sshArgs, command], { cwd, windowsHide: true, stdio: ['pipe','pipe','pipe'] });
  let errorText = '';
  remote.stderr.on('data', (buffer) => { errorText = `${errorText}${buffer}`.slice(-6000); });
  remote.on('error', () => {});
  const finished = new Promise((resolve) => remote.once('close', resolve));
  const lines = createInterface({ input: remote.stdout, crlfDelay: Infinity });
  const answer = (message) => remote.stdin.write(`${JSON.stringify(message)}\n`);
  let shareId, stopped = false;
  for await (const line of lines) {
    const message = JSON.parse(line);
    if (message.kind === 'pair') {
      assert.match(message.extensionId, /^[a-p]{32}$/);
      const pair = await fetch(`${owner}/admin/pair`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ label: 'Arch実機テスト', extensionId: message.extensionId }), signal: AbortSignal.timeout(5000) });
      assert.equal(pair.status, 200);
      const { code } = await pair.json();
      answer({ code, endpoint });
    } else if (message.kind === 'shared') {
      shareId = await until(async () => (await tool('list_shared_pages')).find((entry) => entry.label === 'Arch実機テスト')?.share_id, '共有中のArchブラウザが見つかりません。');
      const snapshot = await tool('read_page', { share_id: shareId });
      assert.equal(snapshot.data.title, 'Arch実機テスト');
      assert.equal((await tool('scroll_page', { share_id: shareId, direction: 'down' })).status, 'scrolled');
      answer({ kind: 'checked' });
    } else if (message.kind === 'stopped') {
      assert.ok(shareId);
      await until(async () => (await tool('list_shared_pages')).length === 0, '停止後もMCP共有一覧に残っています。');
      await tool('read_page', { share_id: shareId }, true);
      stopped = true;
      remote.stdin.end();
    } else throw new Error('Archから不明なテストイベントが返りました。');
  }
  const code = await finished;
  if (code !== 0) throw new Error(`Archブラウザ検証が途中終了しました（${code}）: ${errorText.trim()}`);
  assert.ok(stopped, 'Archブラウザから完了通知が返りませんでした。');
  console.log('Archの実ブラウザでペアリングし、MCP読み取り・スクロール・共有停止と停止後の拒否を確認しました。');
} catch (error) {
  console.error(`検証段階: ${stage}${stage === 'start_temporary_serve' ? ` (${serveOutput.trim()})` : ''}`);
  throw error;
} finally {
  if (remote?.exitCode === null) {
    remote.stdin.end();
    // 標準入力の切断でテスト側の待機を解放する。
    await Promise.race([new Promise((done) => remote.once('close', done)), delay(2500)]);
    if (remote.exitCode === null) remote.kill();
  }
  if (serve?.exitCode === null) serve.kill();
  await client?.close().catch(() => {});
  await relay?.close();
  const removed = run('ssh', [...sshArgs, `if test -d ${shell(root)}; then rm -rf -- ${shell(root)}; fi; test ! -e ${shell(root)}`]);
  assert.equal(removed.status, 0, 'Archの一時ファイルの削除を確認できません。');
  if (serve) {
    await until(() => nested(status()).every((cfg) => !matchesPort(cfg)), '一時公開の解除を確認できません。');
    assert.deepEqual(status(), before, '実行前後のServe構成が一致しません。');
    console.log('11443の一時公開を解除し、既存Serve設定とArchの一時ファイルの後始末を確認しました。');
  }
}
