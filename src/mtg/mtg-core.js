// MTG録音（段階1）の純粋ロジック。offscreen document と Node のテストの両方から読み込む。
// 方式B：AudioWorklet で取り出した PCM を 16kHz mono 16bit の WAV チャンクにする。
export const SAMPLE_RATE = 16000;
export const CHUNK_SECONDS = 25;
export const MIN_FINAL_SECONDS = 1;
// self/other 合計。25秒×24 ≒ 両話者で約5分ぶん（中継側の無通信自動終了5分と揃える）。
export const QUEUE_MAX_CHUNKS = 24;
export const QUEUE_MAX_BYTES = 24 * 1024 * 1024;
export const SPEAKERS = Object.freeze(["self", "other"]);

// 入力レートから16kHzへ変換する。区間平均（簡易ローパス）＋線形補間で、
// フレーム境界をまたいでも位相が連続するよう状態を持つ。
export function createResampler(inputRate, outputRate = SAMPLE_RATE) {
  if (!(inputRate > 0) || !(outputRate > 0)) throw new RangeError("sample rate");
  const step = inputRate / outputRate;
  const half = Math.max(0, Math.floor(step / 2));
  let history = new Float32Array(0);
  let position = 0; // history 先頭基準の次の出力位置
  return function resample(input) {
    const data = new Float32Array(history.length + input.length);
    data.set(history);
    data.set(input, history.length);
    const out = [];
    while (position + 1 + half < data.length) {
      const base = Math.floor(position);
      let value;
      if (half > 0) {
        let sum = 0;
        const from = Math.max(0, base - half);
        const to = Math.min(data.length - 1, base + half);
        for (let i = from; i <= to; i++) sum += data[i];
        value = sum / (to - from + 1);
      } else {
        const frac = position - base;
        value = data[base] * (1 - frac) + data[base + 1] * frac;
      }
      out.push(value);
      position += step;
    }
    const keepFrom = Math.max(0, Math.floor(position) - half);
    history = data.slice(keepFrom);
    position -= keepFrom;
    return Float32Array.from(out);
  };
}

export function floatToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    out[i] = s < 0 ? Math.round(s * 0x8000) : Math.round(s * 0x7fff);
  }
  return out;
}

// 44バイトの標準ヘッダーを持つ単体で再生・デコードできる WAV を作る。
export function encodeWav(int16, sampleRate = SAMPLE_RATE) {
  const dataBytes = int16.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const ascii = (offset, text) => { for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i)); };
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);
  new Int16Array(buffer, 44).set(int16);
  return new Uint8Array(buffer);
}

// 話者ごとに16kHzサンプルを貯め、CHUNK_SECONDS ごとにサンプル単位で切る（境界の欠けなし）。
export function createChunker({ speaker, chunkSeconds = CHUNK_SECONDS, sampleRate = SAMPLE_RATE, onChunk }) {
  const size = Math.round(chunkSeconds * sampleRate);
  let buffer = new Float32Array(size);
  let filled = 0;
  let seq = 0;
  let startedAt = null;
  function emit() {
    const pcm = buffer.slice(0, filled);
    onChunk({ speaker, seq, startedAt, durationMs: Math.round(filled / sampleRate * 1000), wav: encodeWav(floatToInt16(pcm), sampleRate) });
    seq += 1;
    filled = 0;
    startedAt = null;
    buffer = new Float32Array(size);
  }
  return {
    // nowMs は最後のサンプルを受け取った時点の壁時計。先頭サンプルの時刻を逆算する。
    push(samples, nowMs) {
      let offset = 0;
      while (offset < samples.length) {
        if (startedAt === null) startedAt = Math.round(nowMs - (samples.length - offset) / sampleRate * 1000);
        const take = Math.min(size - filled, samples.length - offset);
        buffer.set(samples.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === size) emit();
      }
    },
    flush(minSeconds = MIN_FINAL_SECONDS) {
      if (filled >= minSeconds * sampleRate) emit();
      else { filled = 0; startedAt = null; }
    },
    get nextSeq() { return seq; },
  };
}

// 送信待ちキュー。上限を超えたら古いものから破棄し、破棄数を記録する。
export function createUploadQueue({ maxChunks = QUEUE_MAX_CHUNKS, maxBytes = QUEUE_MAX_BYTES } = {}) {
  const items = [];
  let bytes = 0;
  const dropped = { self: 0, other: 0 };
  return {
    push(chunk) {
      items.push(chunk);
      bytes += chunk.wav.byteLength;
      while (items.length > maxChunks || bytes > maxBytes) {
        const old = items.shift();
        bytes -= old.wav.byteLength;
        dropped[old.speaker] += 1;
      }
    },
    peek() { return items[0]; },
    shift() { const item = items.shift(); if (item) bytes -= item.wav.byteLength; return item; },
    get length() { return items.length; },
    get bytes() { return bytes; },
    get dropped() { return { ...dropped }; },
  };
}

// 送信失敗時の再試行間隔（ms）。
export function retryDelay(attempt) {
  return Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
}

// HTTP 応答をキュー処理の判断へ変換する。
export function classifyUpload(status) {
  if (status === 200) return "sent";
  if (status === 404 || status === 410 || status === 401 || status === 403) return "session_lost";
  if (status === 400 || status === 409 || status === 413 || status === 415) return "rejected";
  return "retry";
}
