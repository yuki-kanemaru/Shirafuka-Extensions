import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startRelay } from './relay.js';

const extensionId = 'a'.repeat(32);
const authOrigin = `chrome-extension://${extensionId}`;
const token = randomBytes(32).toString('base64url');
const mcpToken = randomBytes(32).toString('base64url');
const jsonHeaders = { 'Content-Type': 'application/json' };

function request(port, path, method, headers, body) {
  return fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
}
function admin(relay, path, method = 'GET', body) {
  return request(relay.privatePort, path, method, { ...jsonHeaders, Authorization: `Bearer ${token}` }, body);
}
function pair(relay, code, origin = authOrigin) {
  return request(relay.browserPort, '/pair', 'POST', { ...jsonHeaders, Origin: origin }, { code });
}
test('端末DBにはハッシュだけ保存し、再起動後は端末のみ復元する', { timeout: 12000 }, async t => {
  const stateHome = await mkdtemp(join(import.meta.dirname, 'test-state-'));
  t.after(() => rm(stateHome, { recursive: true, force: true }));
  const options = { token, mcpToken, stateHome, browserPort: 0, privatePort: 0 };
  const relay = await startRelay(options);
  t.after(() => relay.close());
  const issued = await admin(relay, '/admin/pair', 'POST', { label: '検証端末', extensionId });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  assert.equal((await pair(relay, code, `chrome-extension://${'b'.repeat(32)}`)).status, 403);
  const exchanged = await pair(relay, code);
  assert.equal(exchanged.status, 200);
  const device = await exchanged.json();
  assert.equal((await pair(relay, code)).status, 403);
  const file = await readFile(join(stateHome, 'devices.json'), 'utf8');
  assert.deepEqual(JSON.parse(file), [{ deviceId: device.deviceId, label: device.label, extensionId, tokenHash: createHash('sha256').update(device.token).digest('hex') }]);
  assert.equal(file.includes(device.token) || file.includes(code), false);
  await relay.close();

  // 端末DBの形式と端末の資格情報は再起動をまたいで有効で、ペアリングし直さず録音を開始できる。
  const restarted = await startRelay(options);
  t.after(() => restarted.close());
  const listed = await admin(restarted, '/admin/devices');
  assert.deepEqual(await listed.json(), { devices: [{ deviceId: device.deviceId, label: device.label, extensionId }] });
  const start = () => request(restarted.browserPort, '/mtg/start', 'POST', { ...jsonHeaders, Origin: authOrigin }, { deviceId: device.deviceId, token: device.token });
  assert.equal((await start()).status, 403);
  assert.equal((await admin(restarted, `/admin/devices/${device.deviceId}/scopes`, 'PUT', { scopes: ['bridge', 'mtg'] })).status, 200);
  assert.equal((await start()).status, 200);
  const url = new URL(`http://127.0.0.1:${restarted.privatePort}/mcp`);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...jsonHeaders, Authorization: `Bearer ${token}` }, body: '{}' })).status, 401);
  const client = new Client({ name: '中継テスト', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(transport.sessionId, undefined);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['mtg_latest']);
  const checked = await client.callTool({ name: 'mtg_latest', arguments: {} });
  assert.notEqual(checked.isError, true, JSON.stringify(checked.content));
  assert.equal((await admin(restarted, `/admin/devices/${device.deviceId}`, 'DELETE')).status, 200);
  assert.equal((await start()).status, 403);
  assert.deepEqual(JSON.parse(await readFile(join(stateHome, 'devices.json'), 'utf8')), []);
});
test('ペアリングコードは期限切れ後に交換できない', { timeout: 6000 }, async t => {
  const relay = await startRelay({ token, mcpToken, memory: true, browserPort: 0, privatePort: 0, pairTtlMs: 25 });
  t.after(() => relay.close());
  const issued = await admin(relay, '/admin/pair', 'POST', { label: '検証端末', extensionId });
  const { code, expiresAt } = await issued.json();
  await new Promise(resolve => setTimeout(resolve, Math.max(0, expiresAt - Date.now() + 10)));
  assert.equal((await pair(relay, code)).status, 403);
});

test('ペアリングを試行単位で制限する', { timeout: 6000 }, async t => {
  const relay = await startRelay({ token, mcpToken, memory: true, browserPort: 0, privatePort: 0 });
  t.after(() => relay.close());
  for (let attempt = 0; attempt < 20; attempt++) assert.equal((await pair(relay, 'x'.repeat(22))).status, 403);
  const rejected = await pair(relay, 'x'.repeat(22));
  assert.equal(rejected.status, 429);
  assert.ok(Number(rejected.headers.get('Retry-After')) > 0);
});

test('許可した .ts.net の Host だけを拡張入口で受け付ける', { timeout: 6000 }, async t => {
  const relay = await startRelay({ token, mcpToken, host: 'relay.example.ts.net:11443', memory: true, browserPort: 0, privatePort: 0 });
  t.after(() => relay.close());
  // fetch は Host を上書きできないため node:http を使う。
  const status = host => new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: relay.browserPort, path: '/pair', method: 'POST', agent: false, headers: { ...jsonHeaders, Host: host, Origin: authOrigin } }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve([res.statusCode, JSON.parse(body).error]));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ code: 'x'.repeat(22) }));
  });
  assert.deepEqual(await status('relay.example.ts.net:11443'), [403, 'pairing_rejected']);
  assert.deepEqual(await status('other.example.ts.net:11443'), [403, 'forbidden']);
});