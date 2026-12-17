import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { startRelay } from './relay.js';
import { encodeWav, floatToInt16 } from '../src/mtg/mtg-core.js';

const extensionId = 'c'.repeat(32);
const origin = `chrome-extension://${extensionId}`;
const token = randomBytes(32).toString('base64url');
const mcpToken = randomBytes(32).toString('base64url');

function tone(seconds, freq = 440) {
  const samples = new Float32Array(Math.round(seconds * 16000));
  for (let i = 0; i < samples.length; i++) samples[i] = 0.3 * Math.sin(2 * Math.PI * freq * i / 16000);
  return Buffer.from(encodeWav(floatToInt16(samples)));
}
const admin = (relay, path, method = 'GET', body) => fetch(`http://127.0.0.1:${relay.privatePort}${path}`, {
  method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
});
const browser = (relay, path, init = {}) => fetch(`http://127.0.0.1:${relay.browserPort}${path}`, { ...init, headers: { Origin: origin, ...init.headers } });
async function pairDevice(relay, label, scopes) {
  const issued = await admin(relay, '/admin/pair', 'POST', { label, extensionId, ...(scopes ? { scopes } : {}) });
  assert.equal(issued.status, 200);
  const { code } = await issued.json();
  const exchanged = await browser(relay, '/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
  assert.equal(exchanged.status, 200);
  return exchanged.json();
}
const start = (relay, device) => browser(relay, '/mtg/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: device.deviceId, token: device.token }) });
function chunk(relay, session, { speaker = 'other', seq = 0, startedAt = Date.now(), body = tone(1), auth = session.uploadToken, sessionId = session.sessionId } = {}) {
  return browser(relay, '/mtg/chunk', {
    method: 'POST', body,
    headers: { 'Content-Type': 'audio/wav', Authorization: `Bearer ${auth}`, 'X-Mtg-Session': sessionId, 'X-Mtg-Speaker': speaker, 'X-Mtg-Seq': String(seq), 'X-Mtg-Started-At': String(startedAt) },
  });
}
const stop = (relay, session, reason) => browser(relay, '/mtg/stop', {
  method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.uploadToken}`, 'X-Mtg-Session': session.sessionId }, body: JSON.stringify(reason ? { reason } : {}),
});
async function setup(t, extra = {}) {
  const stateHome = await mkdtemp(join(import.meta.dirname, 'test-mtg-'));
  t.after(() => rm(stateHome, { recursive: true, force: true }));
  const relay = await startRelay({ token, mcpToken, stateHome, browserPort: 0, privatePort: 0, ...extra });
  t.after(() => relay.close());
  return { relay, stateHome, mtgHome: join(stateHome, 'mtg') };
}
async function sessionDir(mtgHome, sessionId) {
  const name = (await readdir(mtgHome)).find(entry => entry.endsWith(`_${sessionId}`));
  assert.ok(name, 'セッション別フォルダーが作られる');
  return join(mtgHome, name);
}

test('mtg スコープの端末だけが開始でき、チャンクを話者別・連番で保存する', { timeout: 15000 }, async t => {
  const { relay, mtgHome } = await setup(t);
  const device = await pairDevice(relay, 'MTG端末', ['bridge', 'mtg']);
  const listed = await (await admin(relay, '/admin/devices')).json();
  assert.deepEqual(listed.devices[0].scopes, ['bridge', 'mtg']);

  // 誤った資格情報・別拡張からは開始できない。
  assert.equal((await browser(relay, '/mtg/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: device.deviceId, token: randomBytes(32).toString('base64url') }) })).status, 403);
  const wrongOrigin = await fetch(`http://127.0.0.1:${relay.browserPort}/mtg/start`, { method: 'POST', headers: { Origin: `chrome-extension://${'d'.repeat(32)}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: device.deviceId, token: device.token }) });
  assert.equal(wrongOrigin.status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${relay.browserPort}/mtg/start`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

  const started = await start(relay, device);
  assert.equal(started.status, 200);
  const session = await started.json();
  assert.match(session.sessionId, /^[0-9a-f-]{36}$/);
  assert.match(session.uploadToken, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(session.uploadToken, device.token);
  assert.equal(session.expiresAt - session.startedAt, 3 * 60 * 60_000);

  // 端末トークンではアップロードできない（セッション専用の資格情報だけ）。
  assert.equal((await chunk(relay, session, { auth: device.token })).status, 401);
  assert.equal((await chunk(relay, session, { sessionId: '00000000-0000-4000-8000-000000000000' })).status, 404);

  const t0 = Date.now();
  for (const [speaker, seq] of [['other', 0], ['self', 0], ['other', 1], ['self', 1], ['other', 2]]) {
    const response = await chunk(relay, session, { speaker, seq, startedAt: t0 + seq * 25_000 - 60_000 + 1 });
    assert.equal(response.status, 200, `${speaker}/${seq}`);
    assert.equal((await response.json()).duplicate, false);
  }
  // 同じ連番の再送は冪等、内容違いは衝突として拒否。
  const retry = await chunk(relay, session, { speaker: 'other', seq: 2, startedAt: t0 + 50_000 - 60_000 + 1 });
  assert.equal((await retry.json()).duplicate, true);
  assert.equal((await chunk(relay, session, { speaker: 'other', seq: 2, body: tone(1, 880) })).status, 409);
  // 不正な入力。
  assert.equal((await chunk(relay, session, { speaker: 'both', seq: 3 })).status, 400);
  assert.equal((await chunk(relay, session, { seq: -1 })).status, 400);
  assert.equal((await chunk(relay, session, { seq: 3, body: Buffer.from('not a wav file at all, definitely not') })).status, 400);
  assert.equal((await chunk(relay, session, { seq: 3, startedAt: Date.now() + 3_600_000 })).status, 400);
  assert.equal((await chunk(relay, session, { seq: 3, body: Buffer.alloc(2 * 1024 * 1024 + 2) })).status, 413);

  const sessions = await (await admin(relay, '/admin/mtg/sessions')).json();
  assert.equal(sessions.sessions.length, 1);
  assert.equal(sessions.sessions[0].chunks, 5);
  assert.equal(JSON.stringify(sessions).includes(session.uploadToken), false);

  assert.equal((await stop(relay, session, 'user_stopped')).status, 200);
  assert.equal((await chunk(relay, session, { seq: 3 })).status, 404, '終了後は受け付けない');

  const dir = await sessionDir(mtgHome, session.sessionId);
  assert.deepEqual((await readdir(join(dir, 'other'))).sort(), ['000000.wav', '000001.wav', '000002.wav']);
  assert.deepEqual((await readdir(join(dir, 'self'))).sort(), ['000000.wav', '000001.wav']);
  const meta = JSON.parse(await readFile(join(dir, 'session.json'), 'utf8'));
  assert.equal(meta.sessionId, session.sessionId);
  assert.equal(meta.endReason, 'user_stopped');
  assert.deepEqual(meta.chunks.map(c => `${c.speaker}/${c.seq}`), ['other/0', 'self/0', 'other/1', 'self/1', 'other/2']);
  assert.ok(meta.chunks.every(c => c.durationMs === 1000 && Number.isInteger(c.startedAt)));
  const lines = (await readFile(join(dir, 'chunks.jsonl'), 'utf8')).trim().split('\n');
  assert.equal(lines.length, 5);
  // 保存物にトークンを書かない。
  const saved = await readFile(join(dir, 'session.json'), 'utf8');
  assert.equal(saved.includes(session.uploadToken) || saved.includes(device.token), false);
});

test('用途スコープを分離する：bridge のみの端末は音声を送れず、mtg のみの端末はページ共有に入れない', { timeout: 15000 }, async t => {
  const { relay } = await setup(t);
  const bridgeOnly = await pairDevice(relay, '共有専用');
  const mtgOnly = await pairDevice(relay, '録音専用', ['mtg']);
  const listed = await (await admin(relay, '/admin/devices')).json();
  assert.equal('scopes' in listed.devices.find(d => d.label === '共有専用'), false, '既存形式の端末は一覧の形式を変えない');

  const denied = await start(relay, bridgeOnly);
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: 'scope_denied' });

  const ws = new WebSocket(`ws://127.0.0.1:${relay.browserPort}/bridge`, { origin });
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', deviceId: mtgOnly.deviceId, token: mtgOnly.token }));
  const [code] = await once(ws, 'close');
  assert.equal(code, 4403);

  // mtg セッションの uploadToken を /bridge の auth に使っても通らない。
  const session = await (await start(relay, mtgOnly)).json();
  const ws2 = new WebSocket(`ws://127.0.0.1:${relay.browserPort}/bridge`, { origin });
  await once(ws2, 'open');
  ws2.send(JSON.stringify({ type: 'auth', deviceId: mtgOnly.deviceId, token: session.uploadToken }));
  assert.equal((await once(ws2, 'close'))[0], 4403);

  // スコープを外すと進行中のMTGセッションは終了する。
  const changed = await admin(relay, `/admin/devices/${mtgOnly.deviceId}/scopes`, 'PUT', { scopes: ['bridge'] });
  assert.deepEqual(await changed.json(), { deviceId: mtgOnly.deviceId, label: '録音専用', extensionId, scopes: ['bridge'] });
  assert.equal((await chunk(relay, session)).status, 404);
  assert.equal((await start(relay, mtgOnly)).status, 403);
  assert.equal((await admin(relay, `/admin/devices/${bridgeOnly.deviceId}/scopes`, 'PUT', { scopes: ['nope'] })).status, 400);

  // 端末を削除すると同様に終わる。
  await admin(relay, `/admin/devices/${bridgeOnly.deviceId}/scopes`, 'PUT', { scopes: ['bridge', 'mtg'] });
  const s2 = await (await start(relay, bridgeOnly)).json();
  assert.equal((await admin(relay, `/admin/devices/${bridgeOnly.deviceId}`, 'DELETE')).status, 200);
  assert.equal((await chunk(relay, s2)).status, 404);
});

test('同一端末の再開始は前のセッションを終え、無通信・上限時間で自動終了する', { timeout: 15000 }, async t => {
  const { relay, mtgHome } = await setup(t, { mtgIdleTimeoutMs: 300, mtgMaxDurationMs: 60_000 });
  const device = await pairDevice(relay, '自動終了', ['bridge', 'mtg']);
  const first = await (await start(relay, device)).json();
  const second = await (await start(relay, device)).json();
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal((await chunk(relay, first)).status, 404);
  assert.equal(JSON.parse(await readFile(join(await sessionDir(mtgHome, first.sessionId), 'session.json'), 'utf8')).endReason, 'replaced');
  assert.equal((await chunk(relay, second)).status, 200);
  await delay(600);
  assert.equal((await chunk(relay, second, { seq: 1 })).status, 404);
  assert.equal(JSON.parse(await readFile(join(await sessionDir(mtgHome, second.sessionId), 'session.json'), 'utf8')).endReason, 'idle_timeout');
});

test('上限時間を過ぎたセッションは受け付けず、プリフライトは許可したヘッダーだけ通す', { timeout: 15000 }, async t => {
  const { relay, mtgHome } = await setup(t, { mtgMaxDurationMs: 300 });
  const device = await pairDevice(relay, '上限', ['bridge', 'mtg']);
  const session = await (await start(relay, device)).json();
  await delay(500);
  assert.ok([404, 410].includes((await chunk(relay, session)).status));
  assert.equal(JSON.parse(await readFile(join(await sessionDir(mtgHome, session.sessionId), 'session.json'), 'utf8')).endReason, 'max_duration');
  const ok = await browser(relay, '/mtg/chunk', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization,content-type,x-mtg-session,x-mtg-speaker,x-mtg-seq,x-mtg-started-at' } });
  assert.equal(ok.status, 204);
  const bad = await browser(relay, '/mtg/chunk', { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-evil' } });
  assert.equal(bad.status, 403);
});

test('--memory では保存先が無いため MTG を受け付けない', { timeout: 10000 }, async t => {
  const relay = await startRelay({ token, mcpToken, memory: true, browserPort: 0, privatePort: 0 });
  t.after(() => relay.close());
  const device = await pairDevice(relay, 'メモリ', ['bridge', 'mtg']);
  assert.equal((await start(relay, device)).status, 503);
});

function ffprobe(file) {
  try {
    return JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels:format=duration', '-of', 'json', file], { encoding: 'utf8' }));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

test('保存されたチャンクは単体で ffprobe / ffmpeg がデコードできる', { timeout: 30000 }, async t => {
  const { relay, mtgHome } = await setup(t);
  const device = await pairDevice(relay, 'デコード', ['bridge', 'mtg']);
  const session = await (await start(relay, device)).json();
  assert.equal((await chunk(relay, session, { seq: 0, body: tone(25) })).status, 200);
  assert.equal((await chunk(relay, session, { speaker: 'self', seq: 0, body: tone(3, 300) })).status, 200);
  await stop(relay, session);
  const dir = await sessionDir(mtgHome, session.sessionId);
  const probe = ffprobe(join(dir, 'other', '000000.wav'));
  if (!probe) return t.skip('ffprobe が見つからないため省略');
  assert.deepEqual(probe.streams[0], { codec_name: 'pcm_s16le', sample_rate: '16000', channels: 1 });
  assert.equal(Number(probe.format.duration), 25);
  // 実際に全サンプルをデコードしてエラーが出ないこと。
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', join(dir, 'self', '000000.wav'), '-f', 'null', '-'], { stdio: 'pipe' });
});
