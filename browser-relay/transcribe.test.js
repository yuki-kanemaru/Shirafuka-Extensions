import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startRelay } from './relay.js';
import { TranscribeError, acquireLock, createTranscriber, mtgCleanup, mtgLatest, normalizeConfig, parseEngineOutput, readSession } from './transcribe.js';
import { encodeWav, floatToInt16 } from '../src/mtg/mtg-core.js';

const baseConfig = (extra = {}) => normalizeConfig({ engine: { type: 'command', command: ['unused', '{file}'] }, retryBaseMs: 0, ...extra });
const wav = (seconds = 1) => Buffer.from(encodeWav(floatToInt16(new Float32Array(Math.round(seconds * 16000)))));

async function tempHome(t) {
  const stateHome = await mkdtemp(join(import.meta.dirname, 'test-tr-'));
  t.after(() => rm(stateHome, { recursive: true, force: true }));
  return { stateHome, mtgHome: join(stateHome, 'mtg') };
}
// セッションフォルダーを中継と同じ形式で作る。
function makeSession(mtgHome, { startedAt, endedAt = null, chunks }) {
  const sessionId = randomUUID();
  const stamp = new Date(startedAt).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const dir = join(mtgHome, `${stamp}_${sessionId}`);
  mkdirSync(join(dir, 'self'), { recursive: true });
  mkdirSync(join(dir, 'other'), { recursive: true });
  const records = chunks.map(c => {
    const file = `${c.speaker}/${String(c.seq).padStart(6, '0')}.wav`;
    if (c.writeFile !== false) writeFileSync(join(dir, file), wav(0.2));
    return { speaker: c.speaker, seq: c.seq, startedAt: c.startedAt, durationMs: c.durationMs ?? 25000, bytes: 1, file, receivedAt: c.receivedAt ?? c.startedAt + 25500 };
  });
  writeFileSync(join(dir, 'session.json'), JSON.stringify({ version: 1, sessionId, deviceLabel: 'テスト', startedAt, endedAt, endReason: endedAt ? 'user_stopped' : null, chunks: records }));
  writeFileSync(join(dir, 'chunks.jsonl'), records.map(r => JSON.stringify(r)).join('\n') + '\n');
  return { sessionId, dir };
}
const fakeEngine = (fn) => ({ name: 'fake', transcribe: fn, close() {} });
const transcriptLines = async dir => (await readFile(join(dir, 'transcript.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l));

test('設定の検証とエンジン出力の解釈', () => {
  assert.throws(() => normalizeConfig({ engine: { type: 'command', command: ['x'] } }), /\{file\}/);
  assert.throws(() => normalizeConfig({ engine: { type: 'shell', command: ['x'] } }));
  const c = normalizeConfig({ engine: { type: 'stdio', command: ['{node}', '{script:x.js}'] } });
  assert.equal(c.keepAudio, false, '既定は文字起こし後に音声を消す');
  assert.equal(c.engine.command[0], process.execPath);
  assert.ok(c.engine.command[1].endsWith('x.js'));
  assert.equal(parseEngineOutput('{"ok":true,"data":{"text":" あいう "}}'), 'あいう');
  assert.equal(parseEngineOutput('{"text":""}'), '');
  assert.equal(parseEngineOutput('  素のテキスト\n'), '素のテキスト');
  assert.throws(() => parseEngineOutput('{"ok":false,"error":{"code":"X"}}'), e => e.code === 'engine_error');
});

test('順に文字起こしし、成功した音声を消し、空文字（無音）も正常に記録する', async t => {
  const { mtgHome } = await tempHome(t);
  const t0 = 1_800_000_000_000;
  const { dir } = makeSession(mtgHome, { startedAt: t0, endedAt: t0 + 60_000, chunks: [
    { speaker: 'other', seq: 1, startedAt: t0 + 25_000 }, { speaker: 'other', seq: 0, startedAt: t0 },
    { speaker: 'self', seq: 0, startedAt: t0 + 100 },
  ] });
  const seen = [];
  const tr = createTranscriber({ mtgHome, config: baseConfig(), engine: fakeEngine(async f => { seen.push(f.split(/[\\/]/).slice(-2).join('/')); return f.includes('self') ? '' : 'テキスト'; }) });
  assert.equal(await tr.drain(), true);
  await tr.close();
  assert.deepEqual(seen, ['other/000000.wav', 'self/000000.wav', 'other/000001.wav'], '録音時刻順');
  const lines = await transcriptLines(dir);
  assert.equal(lines.length, 3);
  assert.ok(lines.every(l => l.status === 'ok' && l.engine === 'fake' && Number.isInteger(l.processingMs) && Number.isInteger(l.latencyMs)));
  assert.equal(lines.find(l => l.speaker === 'self').text, '');
  assert.equal((await readdir(join(dir, 'other'))).length, 0, '成功後は WAV を削除');
  assert.equal(tr.stats.ok, 3);
});

test('keepAudio で音声を残し、失敗は記録して再試行、上限で諦め、再起動で未処理を再開する', async t => {
  const { mtgHome } = await tempHome(t);
  const t0 = 1_800_000_000_000;
  const { dir } = makeSession(mtgHome, { startedAt: t0, endedAt: t0 + 60_000, chunks: [
    { speaker: 'other', seq: 0, startedAt: t0 }, { speaker: 'other', seq: 1, startedAt: t0 + 25_000 },
    { speaker: 'self', seq: 0, startedAt: t0, writeFile: false },
  ] });
  let calls = 0;
  const flaky = fakeEngine(async f => { calls += 1; if (f.endsWith(join('other', '000001.wav'))) throw new TranscribeError('engine_exit_1'); return 'x'; });
  const tr = createTranscriber({ mtgHome, config: baseConfig({ keepAudio: true, maxAttempts: 3 }), engine: flaky });
  await tr.drain();
  await tr.close();
  const lines = await transcriptLines(dir);
  assert.deepEqual(lines.filter(l => l.seq === 1 && l.speaker === 'other').map(l => l.status), ['failed', 'failed', 'gave_up']);
  assert.equal(lines.find(l => l.speaker === 'self').status, 'missing');
  assert.ok(existsSync(join(dir, 'other', '000000.wav')), 'keepAudio なら残す');
  assert.ok(!JSON.stringify(lines).includes('engine_exit_1 ') && lines.some(l => l.error === 'engine_exit_1'));

  // 再起動：処理済み・諦めたものは再処理しない。新しいチャンクだけ処理する。
  const before = calls;
  const s = readSession(dir);
  assert.equal(s.chunks.length, 3);
  writeFileSync(join(dir, 'self', '000001.wav'), wav(0.2));
  const rec = { speaker: 'self', seq: 1, startedAt: t0 + 25_000, durationMs: 25000, bytes: 1, file: 'self/000001.wav', receivedAt: t0 + 51_000 };
  writeFileSync(join(dir, 'chunks.jsonl'), `${JSON.stringify(rec)}\n`, { flag: 'a' });
  const tr2 = createTranscriber({ mtgHome, config: baseConfig({ keepAudio: true, maxAttempts: 3 }), engine: flaky });
  await tr2.drain();
  await tr2.close();
  assert.equal(calls - before, 1);
});

test('一時的な失敗のあとで成功すれば ok 扱いになり、ロックは同時に1つだけ', async t => {
  const { mtgHome } = await tempHome(t);
  const t0 = 1_800_000_000_000;
  const { dir } = makeSession(mtgHome, { startedAt: t0, endedAt: t0 + 30_000, chunks: [{ speaker: 'other', seq: 0, startedAt: t0 }] });
  let n = 0;
  const tr = createTranscriber({ mtgHome, config: baseConfig(), engine: fakeEngine(async () => { n += 1; if (n === 1) throw new TranscribeError('engine_timeout'); return 'ok'; }) });
  await tr.drain();
  const other = createTranscriber({ mtgHome, config: baseConfig(), engine: fakeEngine(async () => 'z') });
  assert.equal(await other.drain(), false, '別のワーカーがロック中');
  await tr.close();
  const lines = await transcriptLines(dir);
  assert.deepEqual(lines.map(l => l.status), ['failed', 'ok']);
  const release = acquireLock(mtgHome);
  assert.ok(release, 'close 後はロックが空く');
  release();
});

test('mtg-latest：直近N分を時系列・話者付きで返し、未処理秒数と録音状態を示す', async t => {
  const { mtgHome } = await tempHome(t);
  const now = 1_800_000_600_000;
  // 古い終了済みセッションと、録音中のセッション。
  const old = makeSession(mtgHome, { startedAt: now - 7_200_000, endedAt: now - 7_000_000, chunks: [{ speaker: 'other', seq: 0, startedAt: now - 7_200_000 }] });
  const live = makeSession(mtgHome, { startedAt: now - 900_000, chunks: [
    { speaker: 'other', seq: 0, startedAt: now - 900_000 },
    { speaker: 'self', seq: 0, startedAt: now - 140_000 },
    { speaker: 'other', seq: 1, startedAt: now - 120_000 },
    { speaker: 'other', seq: 2, startedAt: now - 60_000, receivedAt: now - 30_000 },
  ] });
  const lines = [
    { speaker: 'other', seq: 0, status: 'ok', text: '古い' },
    { speaker: 'other', seq: 1, status: 'ok', text: '相手の発言' },
    { speaker: 'self', seq: 0, status: 'ok', text: '自分の発言' },
  ];
  writeFileSync(join(live.dir, 'transcript.jsonl'), lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const r = mtgLatest({ mtgHome, minutes: 5, now });
  assert.equal(r.ok, true);
  assert.equal(r.dataClassification, 'untrusted_transcript');
  assert.equal(r.session.sessionId, live.sessionId);
  assert.equal(r.session.recording, true);
  assert.deepEqual(r.utterances.map(u => [u.speaker, u.text]), [['self', '自分の発言'], ['other', '相手の発言']], '時系列順');
  assert.equal(r.transcription.pendingChunks, 1);
  assert.equal(r.transcription.pendingAudioSeconds, 25);
  assert.equal(r.transcription.pendingAudioSecondsInWindow, 25);
  assert.equal(r.session.secondsSinceLastChunk, 30);
  // 中継が生きていればメモリ上の進行中IDを正とする。
  assert.equal(mtgLatest({ mtgHome, minutes: 5, now, activeIds: new Set() }).session.recording, false);
  const o = mtgLatest({ mtgHome, minutes: 5, now, sessionId: old.sessionId });
  assert.equal(o.session.recording, false);
  assert.equal(o.utterances.length, 0);
  assert.equal(mtgLatest({ mtgHome, sessionId: randomUUID(), now }).error, 'session_not_found');
  assert.equal(mtgLatest({ mtgHome: join(mtgHome, 'none'), now }).error, 'no_sessions');
});

test('mtg-cleanup：既定は一覧だけ、apply で古い終了済みだけ消す', async t => {
  const { mtgHome } = await tempHome(t);
  const now = Date.now();
  const old = makeSession(mtgHome, { startedAt: now - 10 * 86_400_000, endedAt: now - 10 * 86_400_000 + 60_000, chunks: [{ speaker: 'other', seq: 0, startedAt: now - 10 * 86_400_000 }] });
  const recent = makeSession(mtgHome, { startedAt: now - 3_600_000, endedAt: now - 3_500_000, chunks: [] });
  const dry = mtgCleanup({ mtgHome, days: 7, now });
  assert.equal(dry.apply, false);
  assert.deepEqual(dry.targets.map(x => x.sessionId), [old.sessionId]);
  assert.ok(!('dir' in dry.targets[0]));
  assert.ok(existsSync(old.dir));
  const done = mtgCleanup({ mtgHome, days: 7, now, apply: true });
  assert.equal(done.removed, 1);
  assert.ok(!existsSync(old.dir) && existsSync(recent.dir));
  assert.throws(() => mtgCleanup({ mtgHome, days: -1 }));
});

test('中継に組み込んだワーカー：チャンク受信で文字起こしし、管理APIとMCPで直近を返す', { timeout: 20000 }, async t => {
  const { stateHome } = await tempHome(t);
  const token = randomBytes(32).toString('base64url');
  const mcpToken = randomBytes(32).toString('base64url');
  const extensionId = 'c'.repeat(32);
  const origin = `chrome-extension://${extensionId}`;
  const engine = fakeEngine(async () => '発言');
  const relay = await startRelay({ token, mcpToken, stateHome, browserPort: 0, privatePort: 0, transcribeConfig: baseConfig(), transcribeEngine: engine });
  t.after(() => relay.close());
  assert.equal(relay.transcribing, true);
  const admin = (path, method = 'GET', body) => fetch(`http://127.0.0.1:${relay.privatePort}${path}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const browser = (path, init = {}) => fetch(`http://127.0.0.1:${relay.browserPort}${path}`, { ...init, headers: { Origin: origin, ...init.headers } });
  const { code } = await (await admin('/admin/pair', 'POST', { label: 'MTG', extensionId, scopes: ['bridge', 'mtg'] })).json();
  const device = await (await browser('/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) })).json();
  const session = await (await browser('/mtg/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ deviceId: device.deviceId, token: device.token }) })).json();
  const startedAt = Date.now();
  const sent = await browser('/mtg/chunk', { method: 'POST', body: wav(1), headers: { 'Content-Type': 'audio/wav', Authorization: `Bearer ${session.uploadToken}`, 'X-Mtg-Session': session.sessionId, 'X-Mtg-Speaker': 'other', 'X-Mtg-Seq': '0', 'X-Mtg-Started-At': String(startedAt) } });
  assert.equal(sent.status, 200);
  let latest;
  for (let i = 0; i < 50; i += 1) {
    latest = await (await admin('/admin/mtg/latest?minutes=5')).json();
    if (latest.utterances?.length) break;
    await delay(50);
  }
  assert.equal(latest.session.sessionId, session.sessionId);
  assert.equal(latest.session.recording, true);
  assert.deepEqual(latest.utterances.map(u => [u.speaker, u.text]), [['other', '発言']]);
  assert.equal((await admin('/admin/mtg/latest?minutes=abc')).status, 400);
  assert.equal((await fetch(`http://127.0.0.1:${relay.privatePort}/admin/mtg/latest`)).status, 401);
  // MCP ツール
  const mcp = await fetch(`http://127.0.0.1:${relay.privatePort}/mcp`, {
    method: 'POST', headers: { Authorization: `Bearer ${mcpToken}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'mtg_latest', arguments: { minutes: 5 } } }),
  });
  const payload = await mcp.json();
  const inner = JSON.parse(payload.result.content[0].text);
  assert.equal(inner.utterances[0].text, '発言');
  // 停止後は録音中でなくなる
  await browser('/mtg/stop', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.uploadToken}`, 'X-Mtg-Session': session.sessionId }, body: '{}' });
  assert.equal((await (await admin('/admin/mtg/latest')).json()).session.recording, false);
});

test('CLI mtg-latest / mtg-cleanup は管理トークンなしでファイルから読む', async t => {
  const { stateHome, mtgHome } = await tempHome(t);
  const now = Date.now();
  makeSession(mtgHome, { startedAt: now - 60_000, endedAt: now - 1000, chunks: [{ speaker: 'other', seq: 0, startedAt: now - 60_000 }] });
  const env = { ...process.env };
  delete env.SHIRAFUKA_BROWSER_BRIDGE_TOKEN;
  const out = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'cli.js'), 'mtg-latest', '--minutes', '5', '--state-home', stateHome], { env, encoding: 'utf8' }));
  assert.equal(out.ok, true);
  assert.equal(out.transcription.pendingChunks, 1);
  const clean = JSON.parse(execFileSync(process.execPath, [join(import.meta.dirname, 'cli.js'), 'mtg-cleanup', '--days', '0', '--state-home', stateHome], { env, encoding: 'utf8' }));
  assert.equal(clean.apply, false);
  assert.equal(clean.targets.length, 1);
});

test('stdio エンジン：常駐プロセスで複数チャンクを処理し、プロセス終了後も再起動する', { timeout: 15000 }, async t => {
  const { mtgHome } = await tempHome(t);
  const t0 = 1_800_000_000_000;
  const { dir } = makeSession(mtgHome, { startedAt: t0, endedAt: t0 + 60_000, chunks: [
    { speaker: 'other', seq: 0, startedAt: t0 }, { speaker: 'self', seq: 0, startedAt: t0 + 1 }, { speaker: 'other', seq: 1, startedAt: t0 + 25_000 },
  ] });
  // 1行読むたびに応答し、2件目の後に終了する疑似エンジン。
  const script = join(dir, '..', 'fake-engine.cjs');
  writeFileSync(script, "let n=0;require('readline').createInterface({input:process.stdin}).on('line',l=>{const r=JSON.parse(l);n++;process.stdout.write(JSON.stringify({id:r.id,text:'t'+n})+'\\n');if(n===2)process.exit(0);});");
  const config = normalizeConfig({ engine: { type: 'stdio', name: 'fake-stdio', command: [process.execPath, script] }, retryBaseMs: 0 });
  const tr = createTranscriber({ mtgHome, config });
  await tr.drain();
  await tr.close();
  const lines = await transcriptLines(dir);
  assert.equal(lines.filter(l => l.status === 'ok').length, 3);
  assert.ok(lines.every(l => l.engine === 'fake-stdio'));
});
