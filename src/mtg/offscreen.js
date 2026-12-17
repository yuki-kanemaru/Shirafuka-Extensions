// MTG録音の offscreen document。タブ音声（other）とマイク（self）を別々に 16kHz mono WAV チャンクへ分け、
// browser-relay の /mtg/chunk へ送る。タブ音声は再生用の AudioContext で出力へ戻し、ユーザーが聞こえるようにする。
import { CHUNK_SECONDS, SAMPLE_RATE, classifyUpload, createChunker, createResampler, createUploadQueue, retryDelay } from "./mtg-core.js";

const WORKLET_URL = chrome.runtime.getURL("src/mtg/pcm-worklet.js");
let current = null;
let stage = ""; // 開始失敗時にどの段階かを報告する（内容は含めない）。

function report(extra = {}) {
  if (!current) return;
  void chrome.runtime.sendMessage({
    type: "mtg:status", sessionId: current.session.sessionId, mic: current.mic,
    sent: { ...current.sent }, queued: current.queue.length, dropped: { ...current.dropped(), ...extra.dropped }, lastError: current.lastError
  }).catch(() => {});
}

function ended(reason, notice) {
  if (!current || current.ending) return;
  const sessionId = current.session.sessionId;
  void teardown(reason).then(() => chrome.runtime.sendMessage({ type: "mtg:ended", sessionId, reason, notice }).catch(() => {}));
}

async function upload(chunk) {
  const { origin, sessionId, uploadToken } = current.session;
  const response = await fetch(`${origin}/mtg/chunk`, {
    method: "POST",
    headers: {
      "Content-Type": "audio/wav", Authorization: `Bearer ${uploadToken}`, "X-Mtg-Session": sessionId,
      "X-Mtg-Speaker": chunk.speaker, "X-Mtg-Seq": String(chunk.seq), "X-Mtg-Started-At": String(chunk.startedAt)
    },
    body: chunk.wav, credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(20_000)
  });
  await response.body?.cancel().catch(() => {});
  return classifyUpload(response.status);
}

// キューの先頭から順に送る。失敗時は先頭に残して再試行する（同じ連番の再送は中継側で冪等）。
async function drain() {
  const ctx = current;
  if (!ctx || ctx.draining || ctx.retryTimer !== null) return;
  ctx.draining = true;
  try {
    while (ctx === current && !ctx.ending && ctx.queue.length) {
      const chunk = ctx.queue.peek();
      let outcome;
      try { outcome = await upload(chunk); } catch { outcome = "retry"; }
      if (ctx !== current) return;
      if (outcome === "sent") {
        ctx.queue.shift();
        ctx.sent[chunk.speaker] += 1;
        ctx.attempt = 0;
        ctx.lastError = "";
      } else if (outcome === "rejected") {
        ctx.queue.shift();
        ctx.rejected[chunk.speaker] += 1;
        ctx.lastError = "中継がチャンクを受理しませんでした。";
      } else if (outcome === "session_lost") {
        ended("session_lost", "中継側でMTGセッションが終了したため録音を停止しました。");
        return;
      } else {
        ctx.lastError = "中継へ送信できません。再接続を待っています。";
        report();
        ctx.retryTimer = setTimeout(() => { ctx.retryTimer = null; void drain(); }, retryDelay(ctx.attempt++));
        return;
      }
      report();
    }
  } finally {
    ctx.draining = false;
  }
}

async function tap(context, stream, speaker, ctx) {
  const node = new AudioWorkletNode(context, "shirafuka-pcm-tap", { numberOfInputs: 1, numberOfOutputs: 0, channelCountMode: "explicit", channelCount: 2 });
  const source = context.createMediaStreamSource(stream);
  source.connect(node);
  const resample = createResampler(context.sampleRate, SAMPLE_RATE);
  const chunker = createChunker({ speaker, chunkSeconds: CHUNK_SECONDS, onChunk: (chunk) => { ctx.queue.push(chunk); void drain(); report(); } });
  node.port.onmessage = (event) => { if (ctx === current) chunker.push(resample(event.data), Date.now()); };
  return { node, source, chunker };
}

async function micGranted() {
  // offscreen は許可ダイアログを出せない。拡張ページで許可済みの場合だけマイクを使う。
  try { return (await navigator.permissions.query({ name: "microphone" })).state === "granted"; } catch { return false; }
}

async function begin({ streamId, session }) {
  if (current) throw new Error("既に録音中です。");
  stage = "tab";
  const tabStream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: streamId } }, video: false
  });
  const queue = createUploadQueue();
  const ctx = {
    session, queue, tabStream, micStream: null, mic: "pending", sent: { self: 0, other: 0 }, rejected: { self: 0, other: 0 },
    attempt: 0, retryTimer: null, draining: false, ending: false, lastError: "", taps: [],
    dropped: () => { const d = queue.dropped; return { self: d.self + ctx.rejected.self, other: d.other + ctx.rejected.other }; }
  };
  current = ctx;
  try {
    // タブ音声をそのまま出力へ戻す（tabCapture 中はタブ自体の音が消えるため）。
    stage = "playback";
    ctx.playback = new AudioContext();
    ctx.playback.createMediaStreamSource(tabStream).connect(ctx.playback.destination);
    // 録音側は 16kHz の AudioContext で受け、ブラウザーの高品質なリサンプルを使う。
    stage = "recording";
    ctx.recording = new AudioContext({ sampleRate: SAMPLE_RATE });
    await ctx.recording.audioWorklet.addModule(WORKLET_URL);
    ctx.taps.push(await tap(ctx.recording, tabStream, "other", ctx));
    for (const track of tabStream.getAudioTracks()) track.addEventListener("ended", () => ended("capture_ended", "タブの音声キャプチャが終了したため録音を停止しました。"));
    if (await micGranted()) {
      try {
        ctx.micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
        ctx.taps.push(await tap(ctx.recording, ctx.micStream, "self", ctx));
        ctx.mic = "recording";
        for (const track of ctx.micStream.getAudioTracks()) track.addEventListener("ended", () => { ctx.mic = "ended"; report(); });
      } catch {
        ctx.mic = "unavailable";
      }
    } else {
      ctx.mic = "denied";
    }
    ctx.expiryTimer = setTimeout(() => ended("max_duration", "上限時間に達したため録音を終了しました。"), Math.max(0, session.expiresAt - Date.now()));
    ctx.heartbeat = setInterval(() => {
      if (ctx !== current) return;
      void fetch(`${session.origin}/mtg/heartbeat`, {
        method: "POST", headers: { Authorization: `Bearer ${session.uploadToken}`, "X-Mtg-Session": session.sessionId },
        credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5000)
      }).then((response) => { if (classifyUpload(response.status) === "session_lost") ended("session_lost", "中継側でMTGセッションが終了したため録音を停止しました。"); }, () => {});
    }, 60_000);
    report();
  } catch (error) {
    await teardown("extension_error");
    throw error;
  }
}

async function teardown(reason) {
  const ctx = current;
  if (!ctx || ctx.ending) return;
  ctx.ending = true;
  clearTimeout(ctx.expiryTimer);
  clearInterval(ctx.heartbeat);
  for (const { node } of ctx.taps) node.port.postMessage("flush");
  await new Promise((resolve) => setTimeout(resolve, 150));
  for (const { chunker } of ctx.taps) chunker.flush();
  for (const stream of [ctx.tabStream, ctx.micStream]) stream?.getTracks().forEach((track) => track.stop());
  await Promise.all([ctx.playback?.close(), ctx.recording?.close()].map((p) => p?.catch(() => {})));
  // 最後のチャンクを最大5秒だけ送ってから終える（中継が落ちていれば残りは破棄）。
  if (reason !== "session_lost") {
    clearTimeout(ctx.retryTimer);
    ctx.retryTimer = null;
    ctx.draining = false;
    const deadline = Date.now() + 5000;
    while (ctx.queue.length && Date.now() < deadline) {
      let outcome;
      try { outcome = await upload(ctx.queue.peek()); } catch { outcome = "retry"; }
      if (outcome === "sent" || outcome === "rejected") ctx.queue.shift();
      else if (outcome === "session_lost") break;
      else await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  current = null;
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.target !== "mtg-offscreen") return;
  if (message.type === "start") {
    begin(message).then(() => respond({ ok: true }), (error) => respond({ ok: false, error: error?.message?.startsWith("既に") ? error.message : `タブ音声の録音を開始できませんでした（${String(error?.name ?? "Error").replace(/[^A-Za-z]/g, "").slice(0, 40)}@${stage}）。` }));
    return true;
  }
  if (message.type === "stop") {
    teardown(message.reason ?? "user_stopped").then(() => respond({ ok: true }));
    return true;
  }
});
