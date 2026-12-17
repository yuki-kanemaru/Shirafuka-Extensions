#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { request } from 'node:http';
import { startRelay, BROWSER_PORT, PRIVATE_PORT } from './relay.js';
import { createTranscriber, loadConfig, mtgCleanup, mtgLatest } from './transcribe.js';

const USAGE = `使用方法:
  node cli.js start [--state-home PATH | --memory] [--browser-port ${BROWSER_PORT}] [--private-port ${PRIVATE_PORT}]
  node cli.js pair --label LABEL --extension-id ID [--scopes bridge,mtg] [--private-port ${PRIVATE_PORT}]
  node cli.js list [--private-port ${PRIVATE_PORT}]
  node cli.js scopes --device-id ID --scopes bridge|mtg|bridge,mtg [--private-port ${PRIVATE_PORT}]
  node cli.js mtg-sessions [--private-port ${PRIVATE_PORT}]
  node cli.js revoke --device-id ID [--private-port ${PRIVATE_PORT}]
  node cli.js mtg-latest [--minutes 10] [--session ID] [--state-home PATH]
  node cli.js mtg-transcribe [--watch] [--state-home PATH]
  node cli.js mtg-cleanup --days N [--apply] [--state-home PATH]`;

const FILE_COMMANDS = new Set(['mtg-latest', 'mtg-transcribe', 'mtg-cleanup']);

// 中継の管理トークンを使わず、保存フォルダーだけを読む（SSH 経由の Muse からも叩ける）。
async function fileCommand(command, args) {
  const options = { 'state-home': { type: 'string' } };
  if (command === 'mtg-latest') Object.assign(options, { minutes: { type: 'string' }, session: { type: 'string' } });
  else if (command === 'mtg-transcribe') options.watch = { type: 'boolean' };
  else Object.assign(options, { days: { type: 'string' }, apply: { type: 'boolean' } });
  let values;
  try { ({ values } = parseArgs({ args, options })); }
  catch { throw new Error(USAGE); }
  if (values['state-home'] === '') throw new Error('--state-home に空でないパスを指定してください。');
  const stateHome = values['state-home'] === undefined ? join(homedir(), '.shirafuka-browser-bridge') : resolve(values['state-home']);
  const mtgHome = join(stateHome, 'mtg');
  if (command === 'mtg-latest') {
    if (values.minutes !== undefined && (!/^\d{1,3}$/.test(values.minutes) || Number(values.minutes) < 1 || Number(values.minutes) > 180)) throw new Error('--minutes には1〜180の整数を指定してください。');
    if (values.session !== undefined && !/^[0-9a-f-]{36}$/.test(values.session)) throw new Error('--session にはセッションIDを指定してください。');
    const result = mtgLatest({ mtgHome, minutes: values.minutes === undefined ? 10 : Number(values.minutes), sessionId: values.session });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 2;
    return;
  }
  if (command === 'mtg-cleanup') {
    if (values.days === undefined || !/^\d{1,4}$/.test(values.days)) throw new Error('--days には0以上の整数を指定してください。');
    console.log(JSON.stringify(mtgCleanup({ mtgHome, days: Number(values.days), apply: values.apply === true })));
    return;
  }
  const config = loadConfig(stateHome);
  if (!config) throw new Error(`${join(stateHome, 'mtg-transcribe.json')} がありません。docs/mtg-listen.md の設定例を参照してください。`);
  const transcriber = createTranscriber({ mtgHome, config });
  if (!values.watch) {
    const ok = await transcriber.drain();
    await transcriber.close();
    if (!ok) throw new Error('別の文字起こしワーカー（中継など）が処理中です。');
    console.log(JSON.stringify(summary(transcriber.stats)));
    return;
  }
  // 常駐：中継が文字起こししていない間の代替。数秒ごとに新しいチャンクを確認する。
  const timer = setInterval(() => { transcriber.notify(); }, 3000);
  const stop = () => { clearInterval(timer); void transcriber.close().then(() => console.log(JSON.stringify(summary(transcriber.stats)))); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  transcriber.start();
  console.log(JSON.stringify({ watching: true, holdsLock: transcriber.active }));
}
function summary(stats) {
  const ms = [...stats.processingMs].sort((a, b) => a - b);
  const pick = q => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(q * ms.length))] : null);
  return { ok: stats.ok, failed: stats.failed, gaveUp: stats.gaveUp, missing: stats.missing, processingMsMedian: pick(0.5), processingMsMax: ms.length ? ms[ms.length - 1] : null };
}

function scopesOption(value) {
  if (value === undefined) return undefined;
  const scopes = value.split(',').map(s => s.trim()).filter(Boolean);
  if (!scopes.length || scopes.some(s => s !== 'bridge' && s !== 'mtg') || new Set(scopes).size !== scopes.length) throw new Error('--scopes には bridge / mtg をカンマ区切りで指定してください。');
  return scopes;
}

function portOption(value, fallback, allowZero) {
  if (value === undefined) return fallback;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65535 || (!allowZero && Number(value) === 0)) throw new Error('ポート番号が無効です。');
  return Number(value);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === '--help' || command === 'help') return console.log(USAGE);
  if (FILE_COMMANDS.has(command)) return fileCommand(command, args);
  const options = { 'private-port': { type: 'string' } };
  if (command === 'start') Object.assign(options, { 'state-home': { type: 'string' }, memory: { type: 'boolean' }, 'browser-port': { type: 'string' } });
  else if (command === 'pair') Object.assign(options, { label: { type: 'string' }, 'extension-id': { type: 'string' }, scopes: { type: 'string' } });
  else if (command === 'revoke') options['device-id'] = { type: 'string' };
  else if (command === 'scopes') Object.assign(options, { 'device-id': { type: 'string' }, scopes: { type: 'string' } });
  else if (command !== 'list' && command !== 'mtg-sessions') throw new Error(USAGE);
  let values;
  try { ({ values } = parseArgs({ args, options })); }
  catch { throw new Error(USAGE); }
  const privatePort = portOption(values['private-port'], PRIVATE_PORT, command === 'start');
  if (command === 'start') {
    if (values.memory && values['state-home'] !== undefined) throw new Error('--memory と --state-home は同時に指定できません。');
    if (values['state-home'] === '') throw new Error('--state-home に空でないパスを指定してください。');
    const relay = await startRelay({
      privatePort,
      browserPort: portOption(values['browser-port'], BROWSER_PORT, true),
      memory: values.memory,
      stateHome: values['state-home'] === undefined ? undefined : resolve(values['state-home']),
    });
    const handleSignal = () => { void relay.close(); };
    process.once('SIGINT', handleSignal);
    process.once('SIGTERM', handleSignal);
    console.log(JSON.stringify({ browserPort: relay.browserPort, privatePort: relay.privatePort, transcribing: relay.transcribing }));
    return;
  }
  const token = process.env.SHIRAFUKA_BROWSER_BRIDGE_TOKEN;
  if (!token || !/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(token)) throw new Error('SHIRAFUKA_BROWSER_BRIDGE_TOKEN を設定してください。');
  let path = '/admin/devices';
  const headers = { Authorization: `Bearer ${token}` };
  const init = { headers, signal: AbortSignal.timeout(7000) };
  let body;
  if (command === 'pair') {
    if (!values.label || !/^[a-p]{32}$/.test(values['extension-id'] ?? '')) throw new Error(USAGE);
    path = '/admin/pair';
    headers['Content-Type'] = 'application/json';
    init.method = 'POST';
    const scopes = scopesOption(values.scopes);
    body = JSON.stringify({ label: values.label, extensionId: values['extension-id'], ...(scopes ? { scopes } : {}) });
    headers['Content-Length'] = String(Buffer.byteLength(body));
  } else if (command === 'revoke') {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(values['device-id'] ?? '')) throw new Error(USAGE);
    path += `/${values['device-id']}`;
    init.method = 'DELETE';
  } else if (command === 'scopes') {
    const scopes = scopesOption(values.scopes);
    if (!scopes || !/^[A-Za-z0-9_-]{1,128}$/.test(values['device-id'] ?? '')) throw new Error(USAGE);
    path += `/${values['device-id']}/scopes`;
    headers['Content-Type'] = 'application/json';
    init.method = 'PUT';
    body = JSON.stringify({ scopes });
    headers['Content-Length'] = String(Buffer.byteLength(body));
  } else if (command === 'mtg-sessions') {
    path = '/admin/mtg/sessions';
  }
  const data = await new Promise((resolve, reject) => {
    // 管理資格情報を環境設定のプロキシへ送らない。
    const req = request({ hostname: '127.0.0.1', port: privatePort, path, agent: false, ...init }, res => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`管理リクエストに失敗しました（HTTP ${res.statusCode}）。`));
      }
      const malformed = () => reject(new Error('管理リスナーの応答が不正です。'));
      const chunks = [];
      let bytes = 0;
      res.on('error', malformed);
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 131072) { malformed(); res.destroy(); }
        else chunks.push(chunk);
      });
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { malformed(); }
      });
    });
    req.on('error', () => reject(new Error('ローカル管理リスナーへの接続に失敗しました。')));
    req.end(body);
  });
  if (command === 'pair') console.log(JSON.stringify({ code: data.code, expiresAt: data.expiresAt }));
  else if (command === 'revoke') console.log(JSON.stringify({ deviceId: data.deviceId }));
  else if (command === 'scopes') console.log(JSON.stringify({ deviceId: data.deviceId, scopes: data.scopes }));
  else if (command === 'mtg-sessions') console.log(JSON.stringify({ sessions: data.sessions.map(({ sessionId, label, startedAt, chunks }) => ({ sessionId, label, startedAt, chunks })) }));
  else console.log(JSON.stringify({ devices: data.devices.map(({ deviceId, label, extensionId, scopes }) => ({ deviceId, label, extensionId, scopes: scopes ?? ['bridge'] })) }));
}

main().catch(error => {
  console.error(error instanceof Error && error.constructor === Error ? error.message : '中継CLIでエラーが発生しました。');
  process.exitCode = 1;
});
