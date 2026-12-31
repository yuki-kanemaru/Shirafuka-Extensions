import { BridgeError, DEFAULT_ENDPOINT, exchangePairing, getEndpoint, isBoundedString, isRecord } from "./connection.js";
// MTG録音（試作）は独立した状態で動く。メッセージ型は "mtg:" で始まり、ここでの bridge: 処理（中継とのペアリング）とは重ならない。
import "../mtg/mtg-worker.js";
import "../bookmarks/bookmarks-worker.js";

const SETTINGS_URL = chrome.runtime.getURL("src/popup/bridge-settings.html");
const SETTINGS_ACTIONS = new Set(["bridge:state", "bridge:pair", "bridge:forget"]);
const STORAGE_KEY = "browserBridgePairing";
const PAIR_MS = 10_000;
// 端末トークンをコンテンツスクリプトから読めないようにする。
const storageReady = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).then(() => true, () => false);
let managing = false;
let pairingRequest = null;
let permissionRevision = 0;

async function readPairing() {
  if (!await storageReady) throw new BridgeError("資格情報の保存領域を保護できませんでした。");
  const stored = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
  if (!isRecord(stored) || !isBoundedString(stored.deviceId, 256) || !isBoundedString(stored.token, 4096) || !isBoundedString(stored.label, 200)) return null;
  try { if (getEndpoint(stored.origin).origin === stored.origin) return stored; } catch { /* 無効な保存値は使わない。 */ }
  return null;
}

async function assertPermission(endpoint) {
  const revision = permissionRevision;
  const granted = await chrome.permissions.contains({ origins: [endpoint.permission] });
  if (!granted || revision !== permissionRevision) {
    throw new BridgeError("接続先のアクセス権限がありません。接続設定から許可してください。");
  }
}

async function pair(message) {
  const code = typeof message.code === "string" ? message.code.trim() : "";
  if (!isBoundedString(code, 256)) throw new BridgeError("ペアリングコードを入力してください。");
  const endpoint = getEndpoint(message.endpoint);
  await assertPermission(endpoint);
  const abort = new AbortController();
  pairingRequest = abort;
  const timer = setTimeout(() => abort.abort(), PAIR_MS);
  try {
    const pairing = await exchangePairing(endpoint, code, abort.signal);
    if (abort.signal.aborted) throw new BridgeError("ペアリングを中止しました。");
    await assertPermission(endpoint);
    if (abort.signal.aborted) throw new BridgeError("ペアリングを中止しました。");
    await chrome.storage.local.set({ [STORAGE_KEY]: pairing });
  } finally {
    clearTimeout(timer);
    pairingRequest = null;
  }
}

async function getState() {
  const pairing = await readPairing();
  // 端末トークンは画面へ渡さない。
  return { paired: Boolean(pairing), endpoint: pairing?.origin ?? DEFAULT_ENDPOINT, label: pairing?.label ?? "", managing };
}

async function handle(message) {
  if (message.type === "bridge:state") return getState();
  if (managing) throw new BridgeError("接続設定を処理中です。");
  managing = true;
  try {
    if (message.type === "bridge:pair") return await pair(message);
    if (!await storageReady) throw new BridgeError("資格情報の保存領域を確認できませんでした。");
    await chrome.storage.local.remove(STORAGE_KEY);
  } finally {
    managing = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !isRecord(message)) return;
  // 通常タブとして開いた接続設定ページ以外には権限を与えない。
  const isSettings = sender.url === SETTINGS_URL && Number.isInteger(sender.tab?.id) && !sender.tab.incognito && sender.frameId === 0;
  if (!isSettings || !SETTINGS_ACTIONS.has(message.type)) return;
  handle(message).then(
    (value) => respond({ ok: true, value }),
    (error) => respond({ ok: false, error: error instanceof BridgeError ? error.message : "処理できませんでした。接続先を確認してください。" })
  );
  return true;
});

chrome.permissions.onRemoved.addListener(({ origins }) => {
  if (!origins?.length) return;
  permissionRevision += 1;
  pairingRequest?.abort();
});
