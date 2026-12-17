// DSH Desktopのローカル認証情報プロバイダーで中継用キーを管理する。
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { startRelay, PRIVATE_PORT } from './relay.js';
import { mtgCleanup, mtgLatest } from './transcribe.js';

const ADMIN_REF = 'SHIRAFUKA_BROWSER_BRIDGE_TOKEN';
const MCP_REF = 'SHIRAFUKA_BROWSER_MCP_TOKEN';
const usage = 'start / list / pair <拡張ID> / probe / scopes <端末ID> <bridge,mtg> / mtg-sessions / mtg-latest [分] / mtg-cleanup <日数> [apply]';
const endpoint = `http://127.0.0.1:${PRIVATE_PORT}`;
const mtgHome = path.join(homedir(), '.shirafuka-browser-bridge', 'mtg');

async function credentials() {
  if (!process.env.DSH_INSTALL_DIR || !process.env.DSH_HOME) throw new Error('DSHの起動元を確認できません。');
  const require = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
  const load = (name) => import(pathToFileURL(require.resolve(name)).href);
  const [{ Context }, { default: LocalCredentialProvider }, { credentialRef }] = await Promise.all([
    load('@deepseek-ai/cordis'), load('@deepseek-ai/dsh-credentials-local'), load('@deepseek-ai/dsh-credentials'),
  ]);
  const ctx = new Context();
  try {
    await ctx.plugin(LocalCredentialProvider, { dshHome: process.env.DSH_HOME, watch: false });
    if (!ctx.credentials) throw new Error('DSH認証情報プロバイダーを起動できません。');
    return { provider: ctx.credentials, ref: credentialRef, load, close: () => ctx.fiber.dispose() };
  } catch (error) {
    await ctx.fiber.dispose();
    throw error;
  }
}
async function managedKey(ctx, name, create) {
  const ref = ctx.ref(name);
  const current = await ctx.provider.resolve(ref);
  if (current?.source === 'file' && /^[A-Za-z0-9_-]{43}$/.test(current.value)) return current.value;
  if (current || !create) throw new Error(`DSH認証情報 ${name} を使用できません。既存値は上書きしません。`);
  const value = randomBytes(32).toString('base64url');
  await ctx.provider.set(ref, value);
  return value;
}
async function fetchAdmin(auth, route, init = {}) {
  const response = await fetch(endpoint + route, { ...init, redirect: 'error', signal: AbortSignal.timeout(5000), headers: { ...init.headers, Authorization: `Bearer ${auth}` } });
  if (!response.ok) throw new Error(`中継の管理リクエストに失敗しました（HTTP ${response.status}）。`);
  return response.json();
}

async function main() {
  const [command, id, extra, more] = process.argv.slice(2);
  const valid = more === undefined && (
    (['start', 'list', 'probe', 'mtg-sessions'].includes(command) && id === undefined && extra === undefined)
    || (command === 'pair' && /^[a-p]{32}$/.test(id ?? '') && extra === undefined)
    || (command === 'scopes' && /^[A-Za-z0-9_-]{1,128}$/.test(id ?? '') && /^(?:bridge|mtg|bridge,mtg|mtg,bridge)$/.test(extra ?? ''))
    || (command === 'mtg-latest' && (id === undefined || /^\d{1,3}$/.test(id)) && extra === undefined)
    || (command === 'mtg-cleanup' && /^\d{1,4}$/.test(id ?? '') && (extra === undefined || extra === 'apply')));
  if (!valid) throw new Error(usage);
  // ファイルだけを読む操作は管理資格情報を使わない。
  if (command === 'mtg-latest') {
    const minutes = id === undefined ? 10 : Number(id);
    if (minutes < 1 || minutes > 180) throw new Error(usage);
    const result = mtgLatest({ mtgHome, minutes });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (command === 'mtg-cleanup') { console.log(JSON.stringify(mtgCleanup({ mtgHome, days: Number(id), apply: extra === 'apply' }))); return; }
  const ctx = await credentials();
  try {
    if (command === 'start') {
      const token = await managedKey(ctx, ADMIN_REF, true);
      const mcpToken = await managedKey(ctx, MCP_REF, true);
      // 普段使い用の自宅接続。Tailscaleの公開設定とリモート許可Hostは変更しない。
      const relay = await startRelay({ token, mcpToken, host: '' });
      process.once('SIGINT', () => { void relay.close(); });
      process.once('SIGTERM', () => { void relay.close(); });
      console.log('ローカル中継起動: 拡張 127.0.0.1:52863 / DSH 127.0.0.1:52864');
      console.log(relay.transcriber ? (relay.transcribing ? 'MTG文字起こし: 有効' : 'MTG文字起こし: 別プロセスが処理中のため待機') : 'MTG文字起こし: 無効（mtg-transcribe.json なし）');
      return;
    }
    if (command === 'probe') {
      const { probeServer } = await ctx.load('@deepseek-ai/dsh-mcp-client');
      const result = await probeServer({ get: (name) => name === 'credentials' ? ctx.provider : undefined }, {
        serverName: 'shirafuka_browser', transport: 'streamable-http', url: `${endpoint}/mcp`,
        expandTemplates: true, headers: { Authorization: 'Bearer ${credential:SHIRAFUKA_BROWSER_MCP_TOKEN}' }, closeTimeoutMs: 1500,
      }, { timeoutMs: 7000 });
      if (!result.ok || result.closeError) throw new Error(`DSH MCP接続を確認できません（${result.stage ?? 'close'}）。`);
      console.log(JSON.stringify({ tools: result.toolNames }));
      return;
    }
    const auth = await managedKey(ctx, ADMIN_REF, false);
    if (command === 'scopes') {
      const scopes = extra.split(',');
      const device = await fetchAdmin(auth, `/admin/devices/${id}/scopes`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scopes }) });
      console.log(JSON.stringify({ deviceId: device.deviceId, scopes: device.scopes }));
      return;
    }
    if (command === 'mtg-sessions') {
      const { sessions } = await fetchAdmin(auth, '/admin/mtg/sessions');
      console.log(JSON.stringify({ sessions: sessions.map(({ sessionId, label, startedAt, chunks }) => ({ sessionId, label, startedAt, chunks })) }));
      return;
    }
    const { devices } = await fetchAdmin(auth, '/admin/devices');
    if (command === 'list') { console.log(JSON.stringify({ devices })); return; }
    if (devices.some((device) => device.label === '自宅ブラウザ')) throw new Error('「自宅ブラウザ」はすでに登録済みです。再登録や取消は自動実行しません。');
    const { code } = await fetchAdmin(auth, '/admin/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ label: '自宅ブラウザ', extensionId: id }) });
    const clipboard = spawnSync('clip.exe', { input: Buffer.from(code, 'ascii'), windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], timeout: 5000 });
    if (clipboard.status !== 0) throw new Error('クリップボードにコピーできません。コードは表示していません。');
    console.log('ペアリングコードをクリップボードにコピーしました（有効期限5分）。');
  } finally {
    await ctx.close();
  }
}
main().catch((error) => {
  // APIへの送信内容、鍵、Nodeの内部エラーはログに出さない。
  if (error?.constructor === Error && typeof error.message === 'string' && /^(?:DSH|中継|「自宅|クリップボード|start \/|ローカル)/u.test(error.message)) console.error(error.message);
  else console.error('デスクトップ中継の処理を完了できませんでした。');
  process.exitCode = 1;
});
