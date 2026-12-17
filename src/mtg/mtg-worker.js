// MTG録音（段階1）の service worker 側。既存のページ共有（src/bridge/worker.js）とは独立した状態で動く。
// 状態は chrome.storage.session に置き、SW が休止しても offscreen の録音と整合を取れるようにする。
// 自動開始・再起動後の自動再開はしない（offscreen が無ければ状態を消すだけ）。
import { loadFeatures } from "../lib/features.js";
import { getEndpoint, isBoundedString, isRecord } from "../bridge/connection.js";

const POPUP_URL = chrome.runtime.getURL("src/popup/popup.html");
const OFFSCREEN_PATH = "src/mtg/offscreen.html";
const OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);
const STATE_KEY = "mtgListenState";
const NOTICE_KEY = "mtgListenNotice";
const PAIRING_KEY = "browserBridgePairing";
let starting = false;

class MtgError extends Error {}

async function readState() {
  const value = (await chrome.storage.session.get(STATE_KEY))[STATE_KEY];
  return isRecord(value) ? value : null;
}
async function writeState(state) {
  if (state) await chrome.storage.session.set({ [STATE_KEY]: state });
  else await chrome.storage.session.remove(STATE_KEY);
}
async function setNotice(text) {
  await chrome.storage.session.set({ [NOTICE_KEY]: text });
}
async function hasOffscreen() {
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"], documentUrls: [OFFSCREEN_URL] });
    return contexts.length > 0;
  }
  return false;
}
async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => {});
}
function updateBadge(recording) {
  // ページ共有のバッジ（ON / !）を上書きしないよう、録音中はタイトルで示す。
  void chrome.action.setTitle({ title: recording ? "Shirafuka Extensions（MTG録音中）" : "Shirafuka Extensions" }).catch(() => {});
}

async function readPairing() {
  const stored = (await chrome.storage.local.get(PAIRING_KEY))[PAIRING_KEY];
  if (!isRecord(stored) || !isBoundedString(stored.deviceId, 256) || !isBoundedString(stored.token, 4096)) return null;
  try { if (getEndpoint(stored.origin).origin === stored.origin) return stored; } catch { /* 無効な保存値は使わない。 */ }
  return null;
}

async function startSession(pairing) {
  let response;
  try {
    response = await fetch(`${pairing.origin}/mtg/start`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: pairing.deviceId, token: pairing.token }),
      credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000)
    });
  } catch {
    throw new MtgError("中継に接続できません。browser-relay が起動しているか確認してください。");
  }
  const data = await response.json().catch(() => null);
  if (response.status === 403 && data?.error === "scope_denied") throw new MtgError("この端末はMTG録音の用途が許可されていません。中継側で `node cli.js scopes --device-id <ID> --scopes bridge,mtg` を実行してください。");
  if (!response.ok || !isRecord(data) || !/^[0-9a-f-]{36}$/.test(data.sessionId ?? "") || !/^[A-Za-z0-9_-]{43}$/.test(data.uploadToken ?? "")) {
    throw new MtgError("中継でMTGセッションを開始できませんでした。");
  }
  return data;
}

async function stopSession(state, reason) {
  if (!state?.sessionId) return;
  await fetch(`${state.origin}/mtg/stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${state.uploadToken}`, "X-Mtg-Session": state.sessionId },
    body: JSON.stringify({ reason }), credentials: "omit", redirect: "error", cache: "no-store", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(5000)
  }).catch(() => {});
}

async function micPermission() {
  try { return (await navigator.permissions.query({ name: "microphone" })).state; } catch { return "unknown"; }
}

async function start({ tabId }) {
  if (starting) throw new MtgError("開始処理中です。");
  starting = true;
  try {
    if (!(await loadFeatures()).mtgListen) throw new MtgError("「MTGを聞かせる（試作）」が無効です。");
    const current = await readState();
    if (current && await hasOffscreen()) throw new MtgError("既に録音中です。先に停止してください。");
    await writeState(null);
    await closeOffscreen();
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab?.active || tab.incognito || !/^https?:/.test(tab.url ?? tab.pendingUrl ?? "https:")) throw new MtgError("通常サイトのアクティブなタブで開始してください。");
    const pairing = await readPairing();
    if (!pairing) throw new MtgError("中継とペアリングされていません。ブラウザ共有の接続設定から先にペアリングしてください。");
    const session = await startSession(pairing);
    const state = {
      phase: "starting", tabId, tabTitle: (tab.title ?? "").slice(0, 200), origin: pairing.origin,
      sessionId: session.sessionId, uploadToken: session.uploadToken, startedAt: Date.now(), expiresAt: session.expiresAt,
      mic: "pending", sent: { self: 0, other: 0 }, queued: 0, dropped: { self: 0, other: 0 }, lastError: ""
    };
    await writeState(state);
    await setNotice("");
    try {
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_PATH, reasons: ["USER_MEDIA", "AUDIO_PLAYBACK"],
        justification: "MTGタブの音声とマイクを録音し、ユーザーへタブ音声を再生し続けるため"
      });
      // ストリームIDは数秒で失効するため、offscreen の準備後・受け渡し直前に、このタブに対してだけ取得する。
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }).catch(() => null);
      if (!streamId) throw new MtgError("このタブの音声を取得できません。タブを選び直してから拡張アイコンを押してください。");
      const reply = await chrome.runtime.sendMessage({
        target: "mtg-offscreen", type: "start", streamId,
        session: { origin: pairing.origin, sessionId: session.sessionId, uploadToken: session.uploadToken, expiresAt: session.expiresAt }
      });
      if (!reply?.ok) throw new MtgError(reply?.error ?? "録音を開始できませんでした。");
    } catch (error) {
      await finish(error instanceof MtgError ? error.message : "録音を開始できませんでした。", "extension_error");
      throw error instanceof MtgError ? error : new MtgError("録音を開始できませんでした。");
    }
    updateBadge(true);
  } finally {
    starting = false;
  }
}

// 録音の終了。offscreen を閉じるとストリームが止まり、タブのキャプチャ表示も消える。
async function finish(notice, reason = "user_stopped") {
  const state = await readState();
  if (await hasOffscreen()) {
    await chrome.runtime.sendMessage({ target: "mtg-offscreen", type: "stop", reason }).catch(() => {});
    await closeOffscreen();
  }
  if (state) await stopSession(state, reason);
  await writeState(null);
  await setNotice(notice);
  updateBadge(false);
}

async function publicState() {
  const state = await readState();
  const notice = (await chrome.storage.session.get(NOTICE_KEY))[NOTICE_KEY] ?? "";
  const features = await loadFeatures();
  const mic = await micPermission();
  if (state && !(await hasOffscreen()) && !starting) {
    // SW再起動などで録音が失われた場合は自動再開せず、状態を片付ける。
    await writeState(null);
    return { enabled: features.mtgListen, recording: false, notice: "録音は終了しています（自動再開はしません）。", micPermission: mic };
  }
  if (!state) return { enabled: features.mtgListen, recording: false, notice, micPermission: mic, paired: Boolean(await readPairing()) };
  return {
    enabled: features.mtgListen, recording: true, phase: state.phase, tabTitle: state.tabTitle, startedAt: state.startedAt,
    expiresAt: state.expiresAt, mic: state.mic, sent: state.sent, queued: state.queued, dropped: state.dropped,
    lastError: state.lastError, micPermission: mic, notice
  };
}

async function onOffscreenStatus(message) {
  const state = await readState();
  if (!state || message.sessionId !== state.sessionId) return;
  if (message.type === "mtg:ended") {
    await finish(typeof message.notice === "string" ? message.notice.slice(0, 200) : "録音を終了しました。", message.reason ?? "capture_ended");
    return;
  }
  await writeState({
    ...state, phase: "recording",
    mic: ["recording", "denied", "unavailable", "ended"].includes(message.mic) ? message.mic : state.mic,
    sent: message.sent ?? state.sent, queued: Number.isInteger(message.queued) ? message.queued : state.queued,
    dropped: message.dropped ?? state.dropped, lastError: typeof message.lastError === "string" ? message.lastError.slice(0, 200) : ""
  });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !isRecord(message) || typeof message.type !== "string" || !message.type.startsWith("mtg:")) return;
  if (sender.url === OFFSCREEN_URL) {
    if (message.type === "mtg:status" || message.type === "mtg:ended") void onOffscreenStatus(message);
    return;
  }
  // 開始・停止・状態取得はツールバーのポップアップからだけ受け付ける。
  if (sender.url !== POPUP_URL || sender.tab) return;
  const run = message.type === "mtg:state" ? publicState()
    : message.type === "mtg:start" && Number.isInteger(message.tabId) ? start({ tabId: message.tabId }).then(publicState)
      : message.type === "mtg:stop" ? finish("録音を停止しました。").then(publicState)
        : Promise.reject(new MtgError("不明な操作です。"));
  run.then(
    (value) => respond({ ok: true, value }),
    (error) => respond({ ok: false, error: error instanceof MtgError ? error.message : "処理できませんでした。" })
  );
  return true;
});

async function stopIfTarget(tabId, notice, reason) {
  const state = await readState();
  if (state?.tabId === tabId) await finish(notice, reason);
}
chrome.tabs.onRemoved.addListener((tabId) => { void stopIfTarget(tabId, "対象タブが閉じられたため録音を終了しました。", "tab_closed"); });
chrome.tabs.onReplaced.addListener((_added, removed) => { void stopIfTarget(removed, "対象タブが置き換わったため録音を終了しました。", "navigated"); });
// ページ遷移（再読み込みを含む）で終了する。MTGアプリは会議中に履歴API・フラグメントでURLを変えるため、
// それらは対象外にして、文書自体が変わるナビゲーションだけを扱う。
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) void stopIfTarget(tabId, "対象タブのページが移動したため録音を終了しました。", "navigated");
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes["shirafuka.features"]) return;
  if (changes["shirafuka.features"].newValue?.mtgListen !== true) void readState().then((state) => state && finish("機能が無効になったため録音を終了しました。"));
});
// 起動時に古い状態を残さない（録音は自動で再開しない）。
chrome.runtime.onStartup.addListener(() => { void writeState(null); });
