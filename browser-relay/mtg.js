// MTG音声チャンクの受け口（段階1）。既存の /bridge（JSON・64KiB）とは別のHTTP入口で、
// 端末ペアリングの資格情報を流用しつつ、端末の用途スコープ "mtg" を持つ場合だけ開始できる。
// 開始後のアップロードはセッション専用の uploadToken だけで認証し、端末トークンは使わない。
// 音声・トークン・発話内容はログやURLへ出さない（このモジュールは何もログ出力しない）。
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const MTG_SAMPLE_RATE = 16000;
export const MTG_CHUNK_MAX_BYTES = 2 * 1024 * 1024; // 16kHz mono 16bit で約65秒ぶん。
export const MTG_MAX_DURATION_MS = 3 * 60 * 60_000;
export const MTG_IDLE_TIMEOUT_MS = 5 * 60_000;
const MAX_SEQ = 100_000;
const MAX_SESSIONS = 64;
const SPEAKERS = new Set(['self', 'other']);
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const deviceToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const startRequest = z.strictObject({ deviceId: opaque, token: deviceToken });
const stopRequest = z.strictObject({ reason: z.enum(['user_stopped', 'tab_closed', 'navigated', 'capture_ended', 'extension_error']).optional() });
const digest = s => createHash('sha256').update(s).digest();

// RIFF/WAVE・PCM・1ch・16kHz・16bit の最小ヘッダー（44バイト）を厳密に検査する。
export function inspectWav(buf) {
  if (buf.length < 46 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  if (buf.readUInt32LE(4) !== buf.length - 8) return null;
  if (buf.toString('ascii', 12, 16) !== 'fmt ' || buf.readUInt32LE(16) !== 16) return null;
  const format = buf.readUInt16LE(20), channels = buf.readUInt16LE(22), rate = buf.readUInt32LE(24);
  const byteRate = buf.readUInt32LE(28), align = buf.readUInt16LE(32), bits = buf.readUInt16LE(34);
  if (format !== 1 || channels !== 1 || rate !== MTG_SAMPLE_RATE || bits !== 16 || align !== 2 || byteRate !== rate * 2) return null;
  if (buf.toString('ascii', 36, 40) !== 'data') return null;
  const dataBytes = buf.readUInt32LE(40);
  if (dataBytes !== buf.length - 44 || dataBytes % 2 !== 0) return null;
  return { samples: dataBytes / 2, durationMs: Math.round(dataBytes / 2 / MTG_SAMPLE_RATE * 1000) };
}

function folderTime(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

export function createMtg({ mtgHome, devices, helpers, maxDurationMs = MTG_MAX_DURATION_MS, idleTimeoutMs = MTG_IDLE_TIMEOUT_MS, onChunk = () => {} }) {
  const { json, bodyJson, checked, singleHeader, RequestError } = helpers;
  const sessions = new Map(); // sessionId -> session
  const byDevice = new Map(); // deviceId -> session
  const usedIds = new Set();

  function writeMeta(session) {
    const meta = {
      version: 1, sessionId: session.sessionId, deviceLabel: session.deviceLabel,
      startedAt: session.startedAt, endedAt: session.endedAt ?? null, endReason: session.endReason ?? null,
      maxDurationMs, sampleRate: MTG_SAMPLE_RATE, format: 'wav-pcm16-mono',
      chunks: session.chunks,
    };
    const temp = join(session.dir, `session-${randomUUID()}.tmp`);
    try {
      writeFileSync(temp, JSON.stringify(meta, null, 2), { mode: 0o600, flag: 'wx' });
      renameSync(temp, join(session.dir, 'session.json'));
    } catch {
      try { rmSync(temp, { force: true }); } catch { /* 元の失敗を優先する。 */ }
    }
  }
  function end(session, reason) {
    if (session.endedAt) return;
    session.endedAt = Date.now();
    session.endReason = reason;
    clearTimeout(session.maxTimer);
    clearTimeout(session.idleTimer);
    sessions.delete(session.sessionId);
    if (byDevice.get(session.deviceId) === session) byDevice.delete(session.deviceId);
    writeMeta(session);
  }
  function touch(session) {
    session.lastSeen = Date.now();
    clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => end(session, 'idle_timeout'), idleTimeoutMs);
    session.idleTimer.unref?.();
  }
  function sessionFromBearer(req) {
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(singleHeader(req, 'authorization') ?? '');
    const sessionId = singleHeader(req, 'x-mtg-session')?.toLowerCase();
    if (!bearer || !sessionId || !uuid.test(sessionId)) throw new RequestError(401, 'unauthorized');
    const session = sessions.get(sessionId);
    if (!session) throw new RequestError(404, 'session_unknown');
    if (!timingSafeEqual(digest(bearer[1]), session.uploadHash)) throw new RequestError(401, 'unauthorized');
    if (Date.now() - session.startedAt >= maxDurationMs) { end(session, 'max_duration'); throw new RequestError(410, 'session_ended'); }
    return session;
  }
  async function bodyBinary(req) {
    if (!/^audio\/wav$/i.test(singleHeader(req, 'content-type') ?? '') || req.headersDistinct['content-encoding']) throw new RequestError(415, 'wav_required');
    const expected = req.headers['content-length'];
    if (expected !== undefined && Number(expected) > MTG_CHUNK_MAX_BYTES) throw new RequestError(413, 'body_too_large');
    return new Promise((resolve, reject) => {
      let len = 0;
      const chunks = [];
      const timer = setTimeout(() => { req.pause(); reject(new RequestError(408, 'request_timeout')); }, 30_000);
      const finish = error => { clearTimeout(timer); if (error) reject(error); else resolve(Buffer.concat(chunks)); };
      req.on('error', () => finish(new RequestError(400, 'invalid_body')));
      req.on('end', () => finish());
      req.on('data', chunk => {
        len += chunk.length;
        if (len > MTG_CHUNK_MAX_BYTES) { req.pause(); finish(new RequestError(413, 'body_too_large')); }
        else chunks.push(chunk);
      });
    });
  }
  function intHeader(req, name, min, max) {
    const value = singleHeader(req, name);
    if (!value || !/^\d{1,16}$/.test(value)) throw new RequestError(400, 'invalid_fields');
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < min || n > max) throw new RequestError(400, 'invalid_fields');
    return n;
  }

  async function handle(req, res, ext) {
    if (req.method !== 'POST') return json(res, 405, { error: 'method_not_allowed' });
    if (!mtgHome) return json(res, 503, { error: 'mtg_unavailable' });
    if (req.url === '/mtg/start') {
      const input = checked(startRequest, await bodyJson(req));
      const device = devices().find(d => d.deviceId === input.deviceId && d.extensionId === ext);
      if (!device || !timingSafeEqual(digest(input.token), Buffer.from(device.tokenHash, 'hex'))) return json(res, 403, { error: 'auth_failed' });
      if (!(device.scopes ?? ['bridge']).includes('mtg')) return json(res, 403, { error: 'scope_denied' });
      const previous = byDevice.get(device.deviceId);
      if (previous) end(previous, 'replaced');
      if (sessions.size >= MAX_SESSIONS) return json(res, 503, { error: 'session_limit' });
      let sessionId;
      do sessionId = randomUUID(); while (usedIds.has(sessionId));
      usedIds.add(sessionId);
      const uploadToken = randomBytes(32).toString('base64url');
      const startedAt = Date.now();
      const dir = join(mtgHome, `${folderTime(startedAt)}_${sessionId}`);
      try {
        mkdirSync(join(dir, 'self'), { recursive: true, mode: 0o700 });
        mkdirSync(join(dir, 'other'), { recursive: true, mode: 0o700 });
      } catch { return json(res, 500, { error: 'storage_unavailable' }); }
      const session = {
        sessionId, deviceId: device.deviceId, deviceLabel: device.label, uploadHash: digest(uploadToken),
        startedAt, dir, chunks: [], received: { self: new Map(), other: new Map() },
      };
      session.maxTimer = setTimeout(() => end(session, 'max_duration'), maxDurationMs);
      session.maxTimer.unref?.();
      sessions.set(sessionId, session);
      byDevice.set(device.deviceId, session);
      touch(session);
      writeMeta(session);
      return json(res, 200, {
        sessionId, uploadToken, startedAt, expiresAt: startedAt + maxDurationMs,
        idleTimeoutMs, chunkMaxBytes: MTG_CHUNK_MAX_BYTES, sampleRate: MTG_SAMPLE_RATE,
      });
    }
    const session = sessionFromBearer(req);
    if (req.url === '/mtg/heartbeat') {
      touch(session);
      return json(res, 200, { sessionId: session.sessionId, expiresAt: session.startedAt + maxDurationMs });
    }
    if (req.url === '/mtg/stop') {
      const { reason = 'user_stopped' } = checked(stopRequest, await bodyJson(req));
      end(session, reason);
      return json(res, 200, { sessionId: session.sessionId, chunks: session.chunks.length });
    }
    if (req.url !== '/mtg/chunk') return json(res, 404, { error: 'not_found' });
    const speaker = singleHeader(req, 'x-mtg-speaker');
    if (!SPEAKERS.has(speaker)) throw new RequestError(400, 'invalid_fields');
    const seq = intHeader(req, 'x-mtg-seq', 0, MAX_SEQ);
    const chunkStartedAt = intHeader(req, 'x-mtg-started-at', 0, 8.64e15);
    // 端末時計のずれを考慮しつつ、開始前・未来のチャンクを拒否する。
    if (chunkStartedAt < session.startedAt - 60_000 || chunkStartedAt > Date.now() + 60_000) throw new RequestError(400, 'invalid_fields');
    const body = await bodyBinary(req);
    const wav = inspectWav(body);
    if (!wav) throw new RequestError(400, 'invalid_wav');
    if (session.endedAt) throw new RequestError(410, 'session_ended');
    touch(session);
    const hash = createHash('sha256').update(body).digest('hex');
    const known = session.received[speaker].get(seq);
    // 同じ連番の再送（結果不明時のリトライ）は冪等に受理し、内容が違う場合だけ拒否する。
    if (known) return known === hash ? json(res, 200, { sessionId: session.sessionId, speaker, seq, duplicate: true }) : json(res, 409, { error: 'seq_conflict' });
    const file = `${speaker}/${String(seq).padStart(6, '0')}.wav`;
    try {
      writeFileSync(join(session.dir, file), body, { mode: 0o600, flag: 'wx' });
    } catch { return json(res, 500, { error: 'storage_unavailable' }); }
    session.received[speaker].set(seq, hash);
    const record = { speaker, seq, startedAt: chunkStartedAt, durationMs: wav.durationMs, bytes: body.length, file, receivedAt: Date.now() };
    session.chunks.push(record);
    try { appendFileSync(join(session.dir, 'chunks.jsonl'), `${JSON.stringify(record)}\n`, { mode: 0o600 }); } catch { /* session.json に残る。 */ }
    writeMeta(session);
    try { onChunk(session.sessionId, record); } catch { /* 文字起こしの通知失敗で受理を失敗させない。 */ }
    return json(res, 200, { sessionId: session.sessionId, speaker, seq, duplicate: false });
  }

  return {
    handle,
    activeSessions: () => [...sessions.values()].map(s => ({ sessionId: s.sessionId, label: s.deviceLabel, startedAt: s.startedAt, chunks: s.chunks.length })),
    endDevice(deviceId, reason) { const s = byDevice.get(deviceId); if (s) end(s, reason); },
    close() { for (const s of [...sessions.values()]) end(s, 'relay_shutdown'); },
  };
}
