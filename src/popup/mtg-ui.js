// ポップアップの「MTGを聞かせる（試作）」パネル。状態は service worker（src/mtg/mtg-worker.js）が持つ。
import { FEATURE_KEY } from "../lib/features.js";
import { visible } from "./bridge-ui-common.js";

const $ = (id) => document.getElementById(`mtg-${id}`);
const panel = $("panel");
const statusText = $("status");
const target = $("target");
const startButton = $("start");
const stopButton = $("stop");
const micText = $("mic");
const feedback = $("feedback");
let state = null;
let ticker = null;

async function send(type, args = {}) {
  const response = await chrome.runtime.sendMessage({ ...args, type: `mtg:${type}` });
  if (!response?.ok) throw new Error(response?.error ?? "拡張機能から応答がありません。");
  return response.value;
}

function elapsed(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = String(Math.floor(total / 60) % 60).padStart(2, "0");
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${m}:${s}` : `${m}:${s}`;
}

function micLine() {
  micText.replaceChildren();
  const describe = { recording: "マイク：録音中", denied: "マイク：未許可のため相手側だけ録音中", unavailable: "マイク：取得できないため相手側だけ録音中", ended: "マイク：途中で切れました", pending: "マイク：準備中" };
  if (state?.recording) {
    micText.textContent = describe[state.mic] ?? "";
    if (state.mic !== "denied") return;
  } else if (state?.micPermission === "granted") {
    micText.textContent = "マイク：許可済み（自分の声も録音します）";
    return;
  } else {
    micText.textContent = "マイク：未許可（相手側の音声だけ録音します）";
  }
  const link = document.createElement("a");
  link.href = chrome.runtime.getURL("src/mtg/mic-permission.html");
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "マイクを許可する（別タブ）";
  micText.append(" ", link);
}

function render() {
  clearInterval(ticker);
  ticker = null;
  panel.hidden = !state?.enabled && !state?.recording;
  if (panel.hidden) return;
  stopButton.hidden = !state.recording;
  startButton.hidden = Boolean(state.recording);
  startButton.disabled = Boolean(state.recording) || !state.enabled;
  if (state.recording) {
    const tick = () => {
      const sent = state.sent ?? { self: 0, other: 0 };
      const dropped = state.dropped ?? { self: 0, other: 0 };
      const parts = [`録音中 ${elapsed(Date.now() - state.startedAt)}`, `送信済み 相手${sent.other}・自分${sent.self}`];
      if (state.queued) parts.push(`送信待ち${state.queued}`);
      if (dropped.self || dropped.other) parts.push(`破棄 相手${dropped.other}・自分${dropped.self}`);
      statusText.textContent = parts.join(" ／ ");
    };
    tick();
    ticker = setInterval(tick, 1000);
    target.textContent = `対象タブ：${visible(state.tabTitle || "（タイトルなし）")}`;
    feedback.textContent = state.lastError ?? "";
  } else {
    statusText.textContent = state.paired === false ? "未録音（先にブラウザ共有の接続設定でペアリングしてください）" : "未録音";
    target.textContent = "";
    feedback.textContent = state.notice ?? "";
  }
  micLine();
}

async function refresh() {
  try { state = await send("state"); } catch (error) { state = null; feedback.textContent = error.message; }
  render();
}

startButton.addEventListener("click", async () => {
  startButton.disabled = true;
  feedback.textContent = "開始しています…";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!Number.isInteger(tab?.id)) throw new Error("アクティブなタブが見つかりません。");
    state = await send("start", { tabId: tab.id });
    feedback.textContent = "";
  } catch (error) {
    feedback.textContent = error.message;
    await refresh();
    feedback.textContent = error.message;
    return;
  }
  render();
});

stopButton.addEventListener("click", async () => {
  stopButton.disabled = true;
  try { state = await send("stop"); } catch (error) { feedback.textContent = error.message; }
  stopButton.disabled = false;
  render();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === "sync" && changes[FEATURE_KEY]) || (area === "session" && (changes.mtgListenState || changes.mtgListenNotice))) void refresh();
});
void refresh();
