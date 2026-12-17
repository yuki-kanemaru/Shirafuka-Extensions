#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { request } from 'node:http';
import { startRelay, BROWSER_PORT, PRIVATE_PORT } from './relay.js';

const USAGE = `使用方法:
  node cli.js start [--state-home PATH | --memory] [--browser-port ${BROWSER_PORT}] [--private-port ${PRIVATE_PORT}]
  node cli.js pair --label LABEL --extension-id ID [--scopes bridge,mtg] [--private-port ${PRIVATE_PORT}]
  node cli.js list [--private-port ${PRIVATE_PORT}]
  node cli.js scopes --device-id ID --scopes bridge|mtg|bridge,mtg [--private-port ${PRIVATE_PORT}]
  node cli.js mtg-sessions [--private-port ${PRIVATE_PORT}]
  node cli.js revoke --device-id ID [--private-port ${PRIVATE_PORT}]`;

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
    console.log(JSON.stringify({ browserPort: relay.browserPort, privatePort: relay.privatePort }));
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
