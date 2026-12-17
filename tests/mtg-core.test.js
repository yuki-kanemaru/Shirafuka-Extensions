import test from "node:test";
import assert from "node:assert/strict";
import { CHUNK_SECONDS, QUEUE_MAX_CHUNKS, SAMPLE_RATE, classifyUpload, createChunker, createResampler, createUploadQueue, encodeWav, floatToInt16, retryDelay } from "../src/mtg/mtg-core.js";
import { inspectWav } from "../browser-relay/mtg.js";

test("WAVは44バイトの標準ヘッダーを持ち、中継の検査を通る", () => {
  const wav = Buffer.from(encodeWav(floatToInt16(new Float32Array(16000).fill(0.5))));
  assert.equal(wav.length, 44 + 32000);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.deepEqual(inspectWav(wav), { samples: 16000, durationMs: 1000 });
  assert.equal(inspectWav(wav.subarray(0, wav.length - 2)), null, "長さが合わないものは拒否");
});

test("Float32→Int16はクリップする", () => {
  assert.deepEqual([...floatToInt16(Float32Array.from([-2, -1, 0, 1, 2, NaN]))], [-32768, -32768, 0, 32767, 32767, 0]);
});

test("リサンプラーは分割入力でも長さが連続し、48kHz→16kHzで約1/3になる", () => {
  const resample = createResampler(48000, SAMPLE_RATE);
  let total = 0;
  for (let i = 0; i < 100; i++) total += resample(new Float32Array(480).fill(0.25)).length;
  assert.ok(Math.abs(total - 16000) <= 2, `16000サンプル前後: ${total}`);
  const same = createResampler(16000, 16000);
  let n = 0;
  for (let i = 0; i < 10; i++) n += same(new Float32Array(1600)).length;
  assert.ok(Math.abs(n - 16000) <= 2);
});

test("チャンカーはサンプル単位で区切り、境界でサンプルを欠かさない", () => {
  const chunks = [];
  const chunker = createChunker({ speaker: "other", chunkSeconds: 1, onChunk: (c) => chunks.push(c) });
  const all = new Float32Array(16000 * 3 + 4000);
  for (let i = 0; i < all.length; i++) all[i] = ((i % 200) - 100) / 200;
  let now = 1_000_000;
  for (let offset = 0; offset < all.length; offset += 1234) {
    const part = all.subarray(offset, Math.min(all.length, offset + 1234));
    now += part.length / 16;
    chunker.push(part, now);
  }
  chunker.flush(0.1);
  assert.deepEqual(chunks.map((c) => c.seq), [0, 1, 2, 3]);
  assert.deepEqual(chunks.map((c) => c.durationMs), [1000, 1000, 1000, 250]);
  // 連結した PCM が元の入力と一致する（欠け・重複なし）。
  const joined = chunks.flatMap((c) => [...new Int16Array(c.wav.buffer, 44)]);
  assert.deepEqual(joined, [...floatToInt16(all)]);
  // 開始時刻はおおむね1秒ずつ進む。
  for (let i = 1; i < 4; i++) assert.ok(Math.abs(chunks[i].startedAt - chunks[i - 1].startedAt - 1000) <= 2);
  assert.ok(chunks.every((c) => c.speaker === "other"));
});

test("最後の端数は最小長未満なら捨てる", () => {
  const chunks = [];
  const chunker = createChunker({ speaker: "self", chunkSeconds: CHUNK_SECONDS, onChunk: (c) => chunks.push(c) });
  chunker.push(new Float32Array(8000), Date.now());
  chunker.flush(1);
  assert.equal(chunks.length, 0);
});

test("送信キューは上限で古いものを破棄して数を残す", () => {
  const queue = createUploadQueue({ maxChunks: 3, maxBytes: 1e9 });
  for (let seq = 0; seq < 5; seq++) queue.push({ speaker: seq % 2 ? "self" : "other", seq, wav: new Uint8Array(10) });
  assert.equal(queue.length, 3);
  assert.deepEqual(queue.dropped, { self: 1, other: 1 });
  assert.equal(queue.peek().seq, 2);
  assert.equal(queue.shift().seq, 2);
  assert.equal(queue.bytes, 20);
  assert.ok(QUEUE_MAX_CHUNKS > 0);
});

test("応答コードと再試行間隔の判定", () => {
  assert.equal(classifyUpload(200), "sent");
  assert.equal(classifyUpload(410), "session_lost");
  assert.equal(classifyUpload(404), "session_lost");
  assert.equal(classifyUpload(409), "rejected");
  assert.equal(classifyUpload(503), "retry");
  assert.equal(retryDelay(0), 1000);
  assert.equal(retryDelay(20), 30_000);
});
