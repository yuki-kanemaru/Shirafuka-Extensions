import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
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
async function readFrame(ws) {
  const [message] = await once(ws, 'message', { signal: AbortSignal.timeout(2500) });
  return JSON.parse(message.toString());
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
  const first = new WebSocket(`ws://127.0.0.1:${relay.browserPort}/bridge`, { origin: authOrigin });
  await once(first, 'open');
  first.send(JSON.stringify({ type: 'auth', deviceId: device.deviceId, token: device.token }));
  assert.deepEqual(await readFrame(first), { type: 'ready', tabProtocol: 1, tabDiagnostics: 1, classroomLinks: 1 });
  const shareId = 'ab5b8d08-4022-48cb-9361-ba2001ae2112';
  first.send(JSON.stringify({ type: 'share', shareId }));
  assert.equal((await readFrame(first)).type, 'shared');
  await relay.close();

  const restarted = await startRelay(options);
  t.after(() => restarted.close());
  const listed = await admin(restarted, '/admin/devices');
  assert.deepEqual(await listed.json(), { devices: [{ deviceId: device.deviceId, label: device.label, extensionId }] });
  const second = new WebSocket(`ws://127.0.0.1:${restarted.browserPort}/bridge`, { origin: authOrigin });
  await once(second, 'open');
  second.send(JSON.stringify({ type: 'auth', deviceId: device.deviceId, token: device.token }));
  assert.deepEqual(await readFrame(second), { type: 'ready', tabProtocol: 1, tabDiagnostics: 1, classroomLinks: 1 });
  const client = new Client({ name: '中継テスト', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${restarted.privatePort}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } } });
  t.after(() => client.close());
  await client.connect(transport);
  assert.equal(transport.sessionId, undefined);
  assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), ['list_shared_pages', 'read_page', 'scroll_page', 'click_element', 'fill_draft', 'list_browsers', 'list_tabs', 'open_tab', 'use_tab', 'mtg_latest']);
  const checked = await client.callTool({ name: 'list_shared_pages', arguments: {} });
  assert.deepEqual(JSON.parse(checked.content[0].text), []);
  const disconnected = once(second, 'close');
  assert.equal((await admin(restarted, `/admin/devices/${device.deviceId}`, 'DELETE')).status, 200);
  assert.equal((await disconnected)[0], 4403);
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

test('MCP HTTPの通信断で保留中の操作を取り消す', { timeout: 6000 }, async t => {
  const relay = await startRelay({ token, mcpToken, memory: true, browserPort: 0, privatePort: 0 });
  t.after(() => relay.close());
  const issued = await admin(relay, '/admin/pair', 'POST', { label: '検証端末', extensionId });
  const registered = await pair(relay, (await issued.json()).code);
  const { deviceId, token: deviceToken } = await registered.json();
  const ws = new WebSocket(`ws://127.0.0.1:${relay.browserPort}/bridge`, { origin: authOrigin });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', deviceId, token: deviceToken }));
  assert.equal((await readFrame(ws)).type, 'ready');
  const shareId = 'ab5b8d08-4022-48cb-9361-ba2001ae2112';
  ws.send(JSON.stringify({ type: 'share', shareId }));
  assert.equal((await readFrame(ws)).type, 'shared');
  const controller = new AbortController();
  const checked = fetch(`http://127.0.0.1:${relay.privatePort}/mcp`, {
    method: 'POST', signal: controller.signal,
    headers: { ...jsonHeaders, Accept: 'application/json, text/event-stream', Authorization: `Bearer ${mcpToken}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'click_element', arguments: { share_id: shareId, element_id: 'e1' } } }),
  }).catch(err => err.name);
  const { type, id } = await readFrame(ws);
  assert.equal(type, 'command');
  const cancelled = readFrame(ws);
  controller.abort();
  assert.equal(await checked, 'AbortError');
  assert.deepEqual(await cancelled, { type: 'cancel', id, shareId });
});

async function tabFixture(t) {
  const relay = await startRelay({ token, mcpToken, memory: true, browserPort: 0, privatePort: 0 });
  t.after(() => relay.close());
  async function register(label) {
    const issued = await admin(relay, '/admin/pair', 'POST', { label, extensionId });
    assert.equal(issued.status, 200);
    const paired = await pair(relay, (await issued.json()).code);
    assert.equal(paired.status, 200);
    return paired.json();
  }
  async function connect(device) {
    const ws = new WebSocket(`ws://127.0.0.1:${relay.browserPort}/bridge`, { origin: authOrigin });
    await once(ws, 'open');
    const frame = await exchange(ws, { type: 'auth', deviceId: device.deviceId, token: device.token });
    assert.deepEqual(frame, { type: 'ready', tabProtocol: 1, tabDiagnostics: 1, classroomLinks: 1 });
    return ws;
  }
  const client = new Client({ name: 'タブ中継テスト', version: '1.0.0' });
  const url = `http://127.0.0.1:${relay.privatePort}/mcp`;
  const headers = { ...jsonHeaders, Accept: 'application/json, text/event-stream', Authorization: `Bearer ${mcpToken}` };
  const transport = new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } });
  t.after(() => client.close());
  await client.connect(transport);
  return { register, connect, call: (name, args = {}) => client.callTool({ name, arguments: args }), url, headers, browserPort: relay.browserPort };
}
function sendFrame(ws, value) { ws.send(JSON.stringify(value)); }
function exchange(ws, value) {
  const reply = readFrame(ws);
  sendFrame(ws, value);
  return reply;
}
async function capability(ws, enabled) {
  sendFrame(ws, { type: 'tab_capability', enabled });
  assert.deepEqual(await exchange(ws, { type: 'ping' }), { type: 'pong' });
}
function toolValue(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  return JSON.parse(result.content[0].text);
}
function toolError(result, pattern) {
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, pattern);
}

 test('タブ操作は明示ONの接続に限り、一覧・新規タブ・共有を中継する', { timeout: 8000 }, async t => {
  const { register, connect, call, browserPort } = await tabFixture(t);
  const device = await register('タブ検証端末');
  const args = { device_id: device.deviceId };
  const unauthed = new WebSocket(`ws://127.0.0.1:${browserPort}/bridge`, { origin: authOrigin });
  await once(unauthed, 'open');
  const rejected = once(unauthed, 'close');
  sendFrame(unauthed, { type: 'tab_capability', enabled: true });
  assert.equal((await rejected)[0], 4401);
  assert.deepEqual(toolValue(await call('list_browsers')), []);
  toolError(await call('list_tabs', args), /tab_capability_unavailable/);

  const ws = await connect(device);
  assert.deepEqual(toolValue(await call('list_browsers')), []);
  toolError(await call('list_tabs', args), /tab_capability_unavailable/);
  await capability(ws, true);
  assert.deepEqual(toolValue(await call('list_browsers')), [{ ...args, label: device.label }]);
  toolError(await call('list_tabs'), /device_id/);
  for (const url of ['example.com', 'file:///page', 'https://user:secret@example.com', 'https://@example.com', 'https:///example.com', `https://example.com/${'a'.repeat(2048)}`]) {
    toolError(await call('open_tab', { ...args, url }), /url/);
  }

  const metadata = { tabId: randomUUID(), origin: 'https://example.com', title: '検証用タブ', active: true };
  const listStartedAt = Date.now();
  const listing = call('list_tabs', args);
  const list = await readFrame(ws);
  assert.deepEqual(list, { type: 'tab_command', id: list.id, action: 'list', args: {}, deadline: list.deadline });
  assert.ok(list.deadline >= listStartedAt + 8000 && list.deadline <= Date.now() + 8000);
  toolError(await call('list_tabs', args), /session_busy/);
  sendFrame(ws, { type: 'tab_result', id: randomUUID(), ok: true, value: { tabs: [] } });
  sendFrame(ws, { type: 'tab_result', id: list.id, ok: true, value: { tabs: [metadata] } });
  assert.deepEqual(toolValue(await listing), { tabs: [metadata] });

  const url = 'https://example.com/path?x=1#target';
  const openStartedAt = Date.now();
  const opening = call('open_tab', { ...args, url });
  const open = await readFrame(ws);
  assert.deepEqual(open, { type: 'tab_command', id: open.id, action: 'open', args: { url }, deadline: open.deadline });
  assert.ok(open.deadline >= openStartedAt + 10000 && open.deadline <= Date.now() + 10000);
  sendFrame(ws, { type: 'tab_result', id: open.id, ok: true, value: metadata });
  assert.deepEqual(toolValue(await opening), metadata);
  assert.deepEqual(toolValue(await call('list_shared_pages')), []);

  const useInput = { ...args, tab_id: metadata.tabId };
  const firstUse = call('use_tab', useInput);
  const use = await readFrame(ws);
  assert.deepEqual(use, { type: 'tab_command', id: use.id, action: 'use', args: { tabId: metadata.tabId }, deadline: use.deadline });
  const other = await connect(await register('別の検証端末'));
  const wrongShare = randomUUID();
  assert.equal((await exchange(other, { type: 'share', shareId: wrongShare })).type, 'shared');
  assert.deepEqual(await exchange(ws, { type: 'tab_result', id: use.id, ok: true, value: { shareId: wrongShare } }), { type: 'tab_cancel', id: use.id });
  toolError(await firstUse, /operation_outcome_unknown.*tab_share_unverified/);

  const secondUse = call('use_tab', useInput);
  const next = await readFrame(ws);
  const shareId = randomUUID();
  assert.equal((await exchange(ws, { type: 'share', shareId })).type, 'shared');
  toolError(await call('read_page', { share_id: shareId }), /share_busy/);
  sendFrame(ws, { type: 'tab_result', id: next.id, ok: true, value: { shareId } });
  assert.deepEqual(toolValue(await secondUse), { share_id: shareId });

  const reading = call('read_page', { share_id: shareId });
  const read = await readFrame(ws);
  assert.equal(read.type, 'command');
  assert.equal(read.action, 'read');
  toolError(await call('list_tabs', args), /session_busy/);
  sendFrame(ws, { type: 'result', id: read.id, shareId, ok: true, value: { title: '', pageText: '', elements: [{ id: 'assignment', kind: 'click', label: '振り返り', url: 'https://classroom.google.com/u/1/c/course/a/task/details' }] } });
  const snapshot = toolValue(await reading);
  assert.equal(snapshot.dataClassification, 'untrusted_page_data');
  assert.equal(snapshot.data.elements[0].url, 'https://classroom.google.com/u/1/c/course/a/task/details');
});

 test('タブ要求をMCP切断・無効化・接続置換で取り消し、次の接続はOFFに戻る', { timeout: 8000 }, async t => {
  const { register, connect, call, url, headers } = await tabFixture(t);
  const device = await register('切断検証端末');
  const args = { device_id: device.deviceId, url: 'https://example.com' };
  const ws = await connect(device);
  await capability(ws, true);
  const controller = new AbortController();
  const checked = fetch(url, {
    method: 'POST', signal: controller.signal, headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'open_tab', arguments: args } }),
  }).catch(err => err.name);
  const aborted = await readFrame(ws);
  const cancelled = readFrame(ws);
  controller.abort();
  assert.equal(await checked, 'AbortError');
  assert.deepEqual(await cancelled, { type: 'tab_cancel', id: aborted.id });

  const opening = call('open_tab', args);
  const open = await readFrame(ws);
  assert.deepEqual(await exchange(ws, { type: 'tab_capability', enabled: false }), { type: 'tab_cancel', id: open.id });
  toolError(await opening, /operation_outcome_unknown.*tab_capability_disabled/);
  assert.deepEqual(toolValue(await call('list_browsers')), []);
  sendFrame(ws, { type: 'tab_result', id: open.id, ok: true, value: { tabId: randomUUID(), origin: args.url, title: '', active: false } });

  await capability(ws, true);
  const replacing = call('open_tab', args);
  const replace = await readFrame(ws);
  const cancelOnReplace = readFrame(ws);
  await connect(device);
  assert.deepEqual(await cancelOnReplace, { type: 'tab_cancel', id: replace.id });
  toolError(await replacing, /operation_outcome_unknown.*connection_replaced/);
  assert.deepEqual(toolValue(await call('list_browsers')), []);
  toolError(await call('open_tab', args), /tab_capability_unavailable/);
});
