import { pageAction } from "./page-agent.js";
import { createTabIndicator } from "./tab-indicator.js";
import { executeTabCommand, TAB_CONTROL_ORIGINS, validTabCommand } from "./tab-control.js";
import { BridgeError, DEFAULT_ENDPOINT, MAX_MESSAGE_BYTES, exchangePairing, getEndpoint, isBoundedString, isRecord, relayReachable } from "./connection.js";
// MTG録音（試作）は独立した状態で動く。メッセージ型は "mtg:" で始まり、ここでの bridge: 処理とは重ならない。
import "../mtg/mtg-worker.js";
import "../bookmarks/bookmarks-worker.js";

const POPUP_URL = chrome.runtime.getURL("src/popup/popup.html");
const SETTINGS_URL = chrome.runtime.getURL("src/popup/bridge-settings.html");
const POPUP_ACTIONS = new Set(["bridge:state", "bridge:share", "bridge:stop", "bridge:approve", "bridge:reject"]);
const SETTINGS_ACTIONS = new Set(["bridge:state", "bridge:pair", "bridge:connect", "bridge:disconnect", "bridge:forget", "bridge:set-tab-control"]);
const STORAGE_KEY = "browserBridgePairing";
const SHARE_MS = 15 * 60_000;
const CONTROL_MS = 10_000;
const HEARTBEAT_MS = 20_000;
const encoder = new TextEncoder();
const storageReady = chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }).then(() => true, () => false);
let connection = null;
let share = null;
let managing = false;
let pairingRequest = null;
let permissionRevision = 0;
let connectionNotice = "";
let shareNotice = "";
let commandNotice = "";
let reconnectTimer = null;
let reconnectDelay = 2_000;
let managementRevision = 0;

function updateBadge() {
  const approval = share?.command?.phase === "approval";
  const text = approval ? "!" : share?.phase === "shared" ? "ON" : "";
  if (text) void chrome.action.setBadgeBackgroundColor({ color: approval ? "#a13200" : "#146c43" }).catch(() => {});
  void chrome.action.setBadgeText({ text }).catch(() => {});
}
const markTab = createTabIndicator(chrome);
void markTab(null);
updateBadge();

async function readPairing() {
  if (!await storageReady) throw new BridgeError("資格情報の保存領域を保護できませんでした。");
  const stored = (await chrome.storage.local.get(STORAGE_KEY))[STORAGE_KEY];
  if (!isRecord(stored) || !isBoundedString(stored.deviceId, 256) || !isBoundedString(stored.token, 4096) || !isBoundedString(stored.label, 200)) return null;
  try { if (getEndpoint(stored.origin).origin === stored.origin) return stored; } catch { /* 無効な保存値は使わない。 */ }
  return null;
}

function send(ctx, message) {
  if (connection !== ctx || ctx.socket.readyState !== WebSocket.OPEN) return false;
  const text = JSON.stringify(message);
  if (encoder.encode(text).byteLength > MAX_MESSAGE_BYTES) return false;
  try {
    ctx.socket.send(text);
    return true;
  } catch {
    disconnect(ctx, "接続が切れました。共有は復元されません。", true);
    return false;
  }
}

function invokePage(target, action, args = {}, mainFrame = false) {
  return chrome.scripting.executeScript({
    target: mainFrame ? { tabId: target.tabId, frameIds: [0] } : { tabId: target.tabId, documentIds: [target.documentId] },
    func: pageAction,
    args: [{ ...args, action, expectedUrl: target.url, shareId: target.id }]
  });
}

function clearPage(target) {
  if (target.documentId) void invokePage(target, "clear").catch(() => {});
}

function stopShare(message, notify = true) {
  const target = share;
  if (!target) return;
  share = null;
  shareNotice = message;
  commandNotice = "";
  clearTimeout(target.timer);
  target.acknowledge?.(false);
  clearTimeout(target.command?.timer);
  if (notify && target.phase !== "init") send(target.connection, { type: "stop", shareId: target.id });
  clearPage(target);
  void markTab(null);
  updateBadge();
}

function disconnect(ctx, message, retry = false) {
  if (!ctx || connection !== ctx) return;
  connection = null;
  cancelTabCommand(ctx);
  connectionNotice = message;
  clearTimeout(ctx.timer);
  clearInterval(ctx.heartbeat);
  stopShare("接続が終了したため共有を停止しました。", false);
  try { ctx.socket.close(); } catch { /* 終了済み */ }
  if (retry && ctx.autoDesired) scheduleReconnect();
}

async function assertPermission(endpoint) {
  const revision = permissionRevision;
  const granted = await chrome.permissions.contains({ origins: [endpoint.permission] });
  if (!granted || revision !== permissionRevision) {
    throw new BridgeError("接続先のアクセス権限がありません。Popupから許可してください。");
  }
}

async function openConnection(endpoint, pairing, automaticRevision = null) {
  if (pairing?.origin !== endpoint.origin) throw new BridgeError("この接続先のペアリングが必要です。");
  await assertPermission(endpoint);
  if (automaticRevision !== null && (automaticRevision !== managementRevision || managing || connection)) return;
  if (connection?.origin === endpoint.origin) return;
  const settingsRevision = managementRevision;
  const permissionsVersion = permissionRevision;
  const reachable = await relayReachable(endpoint);
  if (settingsRevision !== managementRevision || permissionsVersion !== permissionRevision || (automaticRevision !== null && (managing || connection))) return;
  if (!reachable) {
    connectionNotice = endpoint.origin === DEFAULT_ENDPOINT
      ? "自宅PCの中継に到達できません。中継を起動してください。"
      : "Tailscale経由の中継に到達できません。接続先と中継の起動を確認してください。";
    if (pairing.tabControl === true && pairing.paused !== true) scheduleReconnect();
    if (automaticRevision === null) throw new BridgeError(connectionNotice);
    return;
  }
  disconnect(connection, "接続先を切り替えました。");
  const socket = new WebSocket(endpoint.socketUrl);
  const ctx = { id: crypto.randomUUID(), socket, origin: endpoint.origin, deviceId: pairing.deviceId, phase: "connecting", awaitingPong: false,
    autoDesired: pairing.tabControl === true && pairing.paused !== true, tabProtocol: false, tabDiagnostics: false, tabEnabled: false, tabCapabilityRevision: 0, tabHandles: new Map(), tabSeen: new Set(), tabCommand: null,
    indicatorFor: (tabId) => share?.connection === ctx && share.phase === 'shared' && share.tabId === tabId ? share.indicator ?? { group: 'pending', fallback: false } : null };
  connection = ctx;
  connectionNotice = "";
  ctx.timer = setTimeout(() => disconnect(ctx, "接続または認証がタイムアウトしました。", true), CONTROL_MS);
  socket.addEventListener("open", () => {
    if (connection !== ctx) return;
    ctx.phase = "auth";
    if (!send(ctx, { type: "auth", deviceId: pairing.deviceId, token: pairing.token })) disconnect(ctx, "認証を送信できませんでした。", true);
  }, { once: true });
  socket.addEventListener("close", () => disconnect(ctx, "接続が切れました。接続先とペアリングを確認してください。", true));
  socket.addEventListener("error", () => disconnect(ctx, "接続できませんでした。接続先を確認してください。", true));
  socket.addEventListener("message", ({ data }) => receive(ctx, data));
}

function scheduleReconnect() {
  if (reconnectTimer || connection) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void reconnectIfAllowed();
  }, reconnectDelay);
  reconnectDelay = Math.min(20_000, reconnectDelay * 2);
}

async function reconnectIfAllowed() {
  if (connection || managing) return;
  const revision = managementRevision;
  try {
    const pairing = await readPairing();
    if (!pairing?.tabControl || pairing.paused || connection || managing ||
        !await chrome.permissions.contains({ origins: TAB_CONTROL_ORIGINS }) || connection || managing) return;
    await openConnection(getEndpoint(pairing.origin), pairing, revision);
  } catch { /* 設定不備は接続設定から修正する。 */ }
}

function cancelTabCommand(ctx) {
  const command = ctx?.tabCommand;
  if (!command) return;
  ctx.tabCommand = null;
  clearTimeout(command.timer);
  if (command.target && share === command.target) stopShare("自動タブ選択を取り消しました。");
}

function disableTabCapability(ctx) {
  if (!ctx) return;
  ctx.tabCapabilityRevision += 1;
  const wasEnabled = ctx.tabEnabled;
  ctx.tabEnabled = false;
  ctx.tabHandles.clear();
  cancelTabCommand(ctx);
  if (share?.automatic && share.connection === ctx) stopShare("DSHからのタブ操作が無効になりました。");
  if (wasEnabled) send(ctx, { type: "tab_capability", enabled: false });
}

async function syncTabCapability(ctx) {
  if (!ctx?.tabProtocol || !ctx.autoDesired || ctx.phase !== "ready") return;
  const revision = ++ctx.tabCapabilityRevision;
  const allowed = await chrome.permissions.contains({ origins: TAB_CONTROL_ORIGINS }).catch(() => false);
  if (connection !== ctx || revision !== ctx.tabCapabilityRevision || !ctx.autoDesired) return;
  if (!allowed) { disableTabCapability(ctx); return; }
  if (!ctx.tabEnabled) ctx.tabEnabled = send(ctx, { type: "tab_capability", enabled: true });
}

async function setTabControl(message) {
  let pairing = await readPairing();
  if (!pairing || message.pairingId !== pairing.deviceId || typeof message.enabled !== "boolean") throw new BridgeError("ペアリングが変更されました。接続設定を開き直してください。");
  const ctx = connection?.deviceId === pairing.deviceId && connection.origin === pairing.origin ? connection : null;
  if (!message.enabled) {
    if (ctx) ctx.autoDesired = false;
    disableTabCapability(ctx);
  } else if (!await chrome.permissions.contains({ origins: TAB_CONTROL_ORIGINS })) {
    throw new BridgeError("全ウェブサイトへのアクセス権限がありません。");
  }
  pairing = { ...pairing, tabControl: message.enabled, paused: false };
  await chrome.storage.local.set({ [STORAGE_KEY]: pairing });
  if (message.enabled) {
    if (ctx && connection === ctx) {
      ctx.autoDesired = true;
      await syncTabCapability(ctx);
    } else {
      await openConnection(getEndpoint(pairing.origin), pairing);
    }
  }
}

function acceptTabCommand(ctx, message) {
  if (!ctx.tabEnabled || !validTabCommand(message) || ctx.tabSeen.has(message.id)) return;
  if (ctx.tabSeen.size >= 4096) { disableTabCapability(ctx); return; }
  ctx.tabSeen.add(message.id);
  if (ctx.tabCommand) {
    send(ctx, { type: "tab_result", id: message.id, ok: false, error: "tab_busy" });
    return;
  }
  const command = { id: message.id, action: message.action, args: message.args, deadline: Math.min(message.deadline, Date.now() + 10_000), target: null };
  ctx.tabCommand = command;
  command.isLive = () => connection === ctx && ctx.tabEnabled && ctx.tabCommand === command && command.deadline > Date.now();
  command.timer = setTimeout(() => { if (ctx.tabCommand === command) cancelTabCommand(ctx); }, command.deadline - Date.now());
  void executeTabCommand(ctx, command, command.isLive, (tab) => startShare({ ...tab, connectionId: ctx.id }, command)).then(
    (value) => { if (command.isLive()) send(ctx, { type: "tab_result", id: command.id, ok: true, value }); },
    () => {
      if (command.isLive()) send(ctx, { type: "tab_result", id: command.id, ok: false, error: command.action === "open" ? "tab_open_result_unknown" : "tab_action_unavailable" });
    }
  ).finally(() => {
    clearTimeout(command.timer);
    if (ctx.tabCommand === command) ctx.tabCommand = null;
  });
}

async function selectEndpoint(message) {
  const endpoint = getEndpoint(message.endpoint);
  if (connection?.origin !== endpoint.origin) disconnect(connection, "接続先を切り替えました。");
  const pairing = await readPairing();
  // 別接続先への変更時、旧資格情報は送らず保存領域からも破棄する。
  if (pairing && pairing.origin !== endpoint.origin) await chrome.storage.local.remove(STORAGE_KEY);
  return { endpoint, pairing: pairing?.origin === endpoint.origin ? pairing : null };
}

async function pairAndConnect(message) {
  const code = typeof message.code === "string" ? message.code.trim() : "";
  if (!isBoundedString(code, 256)) throw new BridgeError("ペアリングコードを入力してください。");
  const { endpoint } = await selectEndpoint(message);
  disconnect(connection, "ペアリングを開始しました。");
  await assertPermission(endpoint);
  const abort = new AbortController();
  pairingRequest = abort;
  const timer = setTimeout(() => abort.abort(), CONTROL_MS);
  try {
    const pairing = await exchangePairing(endpoint, code, abort.signal);
    if (abort.signal.aborted) throw new BridgeError("ペアリングを中止しました。");
    await assertPermission(endpoint);
    if (abort.signal.aborted) throw new BridgeError("ペアリングを中止しました。");
    pairing.tabControl = message.autoTabs === true && await chrome.permissions.contains({ origins: TAB_CONTROL_ORIGINS });
    if (abort.signal.aborted) throw new BridgeError("ペアリングを中止しました。");
    await chrome.storage.local.set({ [STORAGE_KEY]: pairing });
    if (!abort.signal.aborted) await openConnection(endpoint, pairing);
  } finally {
    clearTimeout(timer);
    pairingRequest = null;
  }
}

function pruneExpired() {
  if (share && Date.now() >= share.expiresAt) stopShare("共有期限が切れました。");
  if (share?.command && Date.now() >= share.command.deadline) abandonCommand(share, share.command);
}

function receive(ctx, data) {
  if (connection !== ctx) return;
  if (typeof data !== "string" || data.length > MAX_MESSAGE_BYTES || encoder.encode(data).byteLength > MAX_MESSAGE_BYTES) {
    disconnect(ctx, "無効な接続データを受信しました。");
    return;
  }
  let message;
  try { message = JSON.parse(data); } catch { disconnect(ctx, "無効な接続データを受信しました。"); return; }
  if (!isRecord(message)) return;
  if (ctx.phase === "auth" && message.type === "ready") {
    clearTimeout(ctx.timer);
    ctx.phase = "ready";
    ctx.tabProtocol = message.tabProtocol === 1;
    ctx.tabDiagnostics = message.tabDiagnostics === 1;
    ctx.classroomLinks = message.classroomLinks === 1;
    reconnectDelay = 2_000;
    void syncTabCapability(ctx);
    ctx.heartbeat = setInterval(() => {
      pruneExpired();
      if (ctx.awaitingPong || !send(ctx, { type: "ping" })) disconnect(ctx, "接続の応答がないため共有を終了しました。", true);
      else ctx.awaitingPong = true;
    }, HEARTBEAT_MS);
    return;
  }
  if (ctx.phase !== "ready") return;
  if (message.type === "pong") { ctx.awaitingPong = false; return; }
  if (message.type === "tab_command") { acceptTabCommand(ctx, message); return; }
  if (message.type === "tab_cancel") {
    if (ctx.tabCommand?.id === message.id) cancelTabCommand(ctx);
    return;
  }
  pruneExpired();
  const target = share;
  if (!target || target.connection !== ctx || target.id !== message.shareId) return;
  if (message.type === "stopped") {
    stopShare("接続先が共有を終了しました。", false);
  } else if (message.type === "shared" && target.phase === "requested") {
    if (!Number.isSafeInteger(message.expiresAt) || message.expiresAt <= Date.now()) {
      stopShare("共有期限を確認できませんでした。");
      return;
    }
    target.phase = "shared";
    target.acknowledge?.(true);
    target.expiresAt = Math.min(target.expiresAt, message.expiresAt);
    clearTimeout(target.timer);
    target.timer = setTimeout(() => stopShare("共有期限が切れました。"), target.expiresAt - Date.now());
    void markTab(target, () => share === target && Date.now() < target.expiresAt, async () => {
      const [injection] = await invokePage(target, "mark", { deadline: target.expiresAt });
      return injection?.documentId === target.documentId && injection.result?.ok === true;
    }).then((result) => { if (share === target) target.indicator = result; }).catch(() => {
      if (share === target) target.indicator = { group: 'failed', fallback: false };
    });
    updateBadge();
  } else if (target.phase === "shared" && message.type === "cancel" && target.command?.id === message.id) {
    abandonCommand(target, target.command, "接続先が操作を取り消しました。");
  } else if (target.phase === "shared" && message.type === "command") {
    acceptCommand(target, message);
  }
}

function isPageUrl(url) {
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) return false;
  try {
    const parsed = new URL(url);
    return !(parsed.username || parsed.password);
  } catch { return false; }
}

async function startShare(message, automatic = null) {
  const ctx = connection;
  if (ctx?.phase !== "ready" || ctx.id !== message.connectionId || managing || (automatic && !automatic.isLive())) throw new BridgeError("接続が変わりました。再度、共有先を確認してください。");
  pruneExpired();
  if (share) {
    if (!automatic || share.command || share.phase !== "shared") throw new BridgeError("先に現在の共有または操作を終了してください。");
    stopShare("DSHで別のタブが指定されました。");
  }
  if (!Number.isInteger(message.tabId) || !isPageUrl(message.url)) throw new BridgeError("通常のウェブページを選択してください。");
  const target = { id: crypto.randomUUID(), connection: ctx, tabId: message.tabId, url: message.url, phase: "init", expiresAt: Date.now() + SHARE_MS, seen: new Set(), command: null };
  target.automatic = Boolean(automatic);
  const acknowledged = automatic ? new Promise((resolve) => { target.acknowledge = resolve; }) : null;
  if (automatic) automatic.target = target;
  share = target;
  shareNotice = "";
  target.timer = setTimeout(() => stopShare("共有の開始を確認できませんでした。"), CONTROL_MS);
  try {
    await assertPermission(getEndpoint(ctx.origin));
    if (automatic) {
      if (share !== target || !automatic.isLive() || !ctx.tabEnabled) throw new BridgeError("タブ操作が取り消されました。");
      target.documentId = message.documentId;
    } else {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (share !== target || active?.id !== target.tabId || active.url !== target.url || active.pendingUrl || active.incognito) throw new BridgeError("表示中のタブが変わったか、共有できません。Popupを開き直してください。");
    }
    const [result] = await invokePage(target, "init", {}, !automatic);
    if (!automatic && result?.frameId === 0 && isBoundedString(result.documentId, 128)) target.documentId = result.documentId;
    if (share !== target || !target.documentId || result?.frameId !== 0 || result.documentId !== target.documentId || result?.result?.ok !== true || result.result.value?.url !== target.url || !await matchesDocument(target) || share !== target || (automatic && !automatic.isLive())) {
      throw new BridgeError("表示中のページを固定できませんでした。");
    }
    target.phase = "requested";
    if (!send(ctx, { type: "share", shareId: target.id })) throw new BridgeError("共有を開始できませんでした。");
    if (automatic) {
      if (!await acknowledged || !automatic.isLive() || share !== target) throw new BridgeError("選択したタブを共有できませんでした。");
      return target.id;
    }
  } catch (error) {
    if (share === target) stopShare("ページを共有できませんでした。");
    else clearPage(target);
    throw new BridgeError(error.message === "表示中のタブが変わりました。Popupを開き直してください。" ? error.message : "ページを共有できませんでした。ページと接続先を確認してください。");
  }
}

async function matchesDocument(target) {
  const frame = await chrome.webNavigation.getFrame({ tabId: target.tabId, frameId: 0 });
  return frame?.documentLifecycle === "active" && frame.documentId === target.documentId && frame.url === target.url;
}

function abandonCommand(target, command, reason = "操作の期限が切れました。必要なら接続先から再度要求してください。") {
  if (target.command !== command || command.cancelled) return;
  if (command.nonce && !commandNotice) commandNotice = reason;
  clearTimeout(command.timer);
  // 注入済み処理は巻き戻せない。応答が戻るまで次の処理を受け付けない。
  if (command.phase === "injecting") command.cancelled = true;
  else target.command = null;
  updateBadge();
}

function isLive(target, command) {
  pruneExpired();
  return share === target && target.connection === connection && target.phase === "shared" && target.command === command && !command.cancelled && Date.now() < command.deadline;
}

function actionArgs(action, args) {
  if (!isRecord(args)) return null;
  switch (action) {
    case "read": return Object.keys(args).length === 0 ? {} : null;
    case "scroll": return ["up", "down"].includes(args.direction) && Object.keys(args).length === 1 ? { direction: args.direction } : null;
    case "click": return isBoundedString(args.elementId, 256) && Object.keys(args).length === 1 ? { elementId: args.elementId } : null;
    case "fill": return isBoundedString(args.elementId, 256) && isBoundedString(args.text, 1000) && Object.keys(args).length === 2 ? { elementId: args.elementId, text: args.text } : null;
    default: return null;
  }
}

function reply(target, command, result) {
  if (!isLive(target, command)) return;
  send(target.connection, { type: "result", id: command.id, shareId: target.id, ...result });
  clearTimeout(command.timer);
  if (target.command === command) target.command = null;
  updateBadge();
}

function acceptCommand(target, message) {
  const { id, action, deadline } = message;
  const now = Date.now();
  if (!isBoundedString(id, 256) || !Number.isSafeInteger(deadline) || deadline <= now || target.seen.has(id)) return;
  if (target.seen.size >= 4096) { stopShare("共有の操作件数上限に達しました。"); return; }
  target.seen.add(id);
  const args = actionArgs(action, message.args);
  if (!args || target.command) {
    if (Date.now() < Math.min(deadline, target.expiresAt)) send(target.connection, { type: "result", id, shareId: target.id, ok: false, error: args ? "busy" : "invalid_command" });
    return;
  }
  const needsPreview = action === "click" || action === "fill";
  const preauthorized = needsPreview && target.automatic && target.connection.tabEnabled;
  const command = { id, action, args, preauthorized, phase: "checking", deadline: Math.min(deadline, target.expiresAt, now + (needsPreview && !preauthorized ? 30_000 : 8_000)) };
  target.command = command;
  command.timer = setTimeout(() => abandonCommand(target, command), command.deadline - now);
  void operate(target, command, needsPreview);
}

const classroomLink = /^https:\/\/classroom\.google\.com(?:\/u\/\d+)?\/(?:c\/[A-Za-z0-9_-]+\/(?:a|sa)\/[A-Za-z0-9_-]+\/details|a\/not-turned-in(?:\/all)?)\/?$/;

function cleanValue(action, value, includeLinks = false) {
  if (!isRecord(value)) return null;
  if (action !== "read") {
    return value.status === { scroll: "scrolled", click: "clicked", fill: "filled" }[action] ? { status: value.status } : null;
  }
  if (typeof value.title !== "string" || typeof value.pageText !== "string" || !Array.isArray(value.elements)) return null;
  const elements = value.elements.slice(0, 30).flatMap((item) => (
    isRecord(item) && isBoundedString(item.id, 256) && ["click", "fill"].includes(item.kind) && typeof item.label === "string"
      ? [{ id: item.id, kind: item.kind, label: item.label.slice(0, 200), ...(includeLinks && item.kind === 'click' && isBoundedString(item.url, 1024) && classroomLink.test(item.url) ? { url: item.url } : {}) }] : []
  ));
  return { title: value.title.slice(0, 200), pageText: value.pageText.slice(0, 8000), elements };
}

async function operate(target, command, preview = false) {
  try {
    if (!isLive(target, command)) return;
    if (!await matchesDocument(target)) {
      if (share === target) stopShare("共有対象のページが変わりました。");
      return;
    }
    if (!isLive(target, command)) return;
    command.phase = "injecting";
    const args = preview ? { kind: command.action, elementId: command.args.elementId } : { ...command.args, ...(command.label === undefined ? {} : { approvedLabel: command.label }) };
    const [injection] = await invokePage(target, preview ? "preview" : command.action, { ...args, deadline: command.deadline });
    if (!isLive(target, command)) return;
    const result = injection?.result;
    if (injection?.documentId !== target.documentId || injection.frameId !== 0 || result?.ok !== true) {
      reply(target, command, { ok: false, error: "page_action_rejected" });
      return;
    }
    if (preview && typeof result.value?.label === "string" && result.value.label.trim() && result.value.label.length <= 200) {
      command.label = result.value.label;
      if (command.preauthorized) {
        command.phase = "checking";
        const authorized = target.connection.tabEnabled && await chrome.permissions.contains({ origins: TAB_CONTROL_ORIGINS });
        if (!authorized || !target.connection.tabEnabled) {
          reply(target, command, { ok: false, error: "tab_capability_unavailable" });
          return;
        }
        await operate(target, command);
        return;
      }
      commandNotice = "";
      command.nonce = crypto.randomUUID();
      command.phase = "approval";
      updateBadge();
      return;
    }
    if (!preview && command.action === "click" && typeof result.value?.classroomAssignmentUrl === "string") {
      const url = result.value.classroomAssignmentUrl;
      const allowed = /^https:\/\/classroom\.google\.com(?:\/u\/\d+)?\/(?:c\/[A-Za-z0-9_-]+\/(?:a|sa)\/[A-Za-z0-9_-]+\/details|a\/not-turned-in(?:\/all)?)\/?$/;
      const destination = new URL(url);
      const account = destination.searchParams.get('authuser');
      const safeAccount = account !== null && account.length <= 254 && /^(?:\d{1,3}|[A-Za-z0-9._+\-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)$/.test(account);
      const query = safeAccount ? `?authuser=${encodeURIComponent(account)}` : '';
      if (!allowed.test(`${destination.origin}${destination.pathname}`) || url !== `${destination.origin}${destination.pathname}${query}` || new URL(target.url).origin !== "https://classroom.google.com") {
        reply(target, command, { ok: false, error: "page_action_rejected" });
        return;
      }
      const tab = await chrome.tabs.get(target.tabId);
      if (!isLive(target, command) || tab.incognito || tab.pendingUrl || tab.url !== target.url) return;
      await chrome.tabs.create({ windowId: tab.windowId, url, active: false });
      reply(target, command, { ok: true, value: { status: "clicked" } });
      return;
    }
    const value = preview ? null : cleanValue(command.action, result.value, target.connection.classroomLinks && new URL(target.url).origin === 'https://classroom.google.com');
    if (value && encoder.encode(JSON.stringify({ type: "result", id: command.id, shareId: target.id, ok: true, value })).byteLength <= MAX_MESSAGE_BYTES) {
      reply(target, command, { ok: true, value });
    } else {
      reply(target, command, { ok: false, error: "invalid_page_result" });
    }
  } catch {
    reply(target, command, { ok: false, error: "page_action_unavailable" });
  } finally {
    if (target.command === command && command.phase === "injecting") {
      clearTimeout(command.timer);
      target.command = null;
      updateBadge();
    }
  }
}

function decide(message) {
  const target = share;
  const command = target?.command;
  if (command?.phase !== "approval" || command.nonce !== message.nonce || target.id !== message.shareId || !isLive(target, command)) {
    throw new BridgeError("承認要求はすでに無効です。");
  }
  if (message.type === "bridge:reject") {
    commandNotice = "操作を拒否しました。";
    reply(target, command, { ok: false, error: "denied_by_user" });
    return;
  }
  command.phase = "checking";
  updateBadge();
  void operate(target, command);
}

async function getState(isSettings) {
  const pairing = await readPairing();
  pruneExpired();
  const connectionState = {
    endpoint: connection?.origin ?? pairing?.origin ?? DEFAULT_ENDPOINT,
    label: pairing?.label ?? "",
    connectionPhase: connection?.phase ?? "disconnected",
    connectionNotice
  };
  // 設定タブに共有中のURL、コマンド本文、承認用の値は渡さない。
  if (isSettings) return { ...connectionState, paired: Boolean(pairing), pairingId: pairing?.deviceId ?? null,
    activeShare: Boolean(share), managing, tabControlEnabled: pairing?.tabControl === true, tabControlAvailable: connection?.tabEnabled === true };
  const target = share;
  const command = target?.command;
  return {
    ...connectionState, connectionId: connection?.id ?? null, shareNotice, commandNotice,
    share: target ? { id: target.id, url: target.url, phase: target.phase, expiresAt: target.expiresAt } : null,
    approval: command?.phase === "approval" ? { nonce: command.nonce, shareId: target.id, url: target.url, action: command.action, label: command.label, text: command.args.text, deadline: command.deadline } : null
  };
}

async function handle(message, isSettings) {
  if (message.type === "bridge:state") return getState(isSettings);
  if (message.type === "bridge:share") return startShare(message);
  if (message.type === "bridge:stop") {
    // 停止は安全側の操作。Popup側の状態取得に失敗しても現在の共有を止められる。
    if (connection?.tabCommand?.action === "use") cancelTabCommand(connection);
    stopShare("共有を停止しました。");
    return;
  }
  if (message.type === "bridge:approve" || message.type === "bridge:reject") return decide(message);
  if (!["bridge:pair", "bridge:connect", "bridge:disconnect", "bridge:forget", "bridge:set-tab-control"].includes(message.type)) throw new BridgeError("不明な操作です。");
  if (managing) throw new BridgeError("接続設定を処理中です。");
  managing = true;
  managementRevision += 1;
  try {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (message.type === "bridge:pair") return await pairAndConnect(message);
    if (message.type === "bridge:set-tab-control") return await setTabControl(message);
    if (message.type === "bridge:connect") {
      const { endpoint, pairing } = await selectEndpoint(message);
      if (pairing?.paused) {
        pairing.paused = false;
        await chrome.storage.local.set({ [STORAGE_KEY]: pairing });
      }
      return await openConnection(endpoint, pairing);
    }
    disconnect(connection, "切断しました。");
    if (message.type === "bridge:disconnect") {
      const pairing = await readPairing();
      if (pairing?.tabControl) await chrome.storage.local.set({ [STORAGE_KEY]: { ...pairing, paused: true } });
    }
    if (message.type === "bridge:forget") {
      if (!await storageReady) throw new BridgeError("資格情報の保存領域を確認できませんでした。");
      await chrome.storage.local.remove(STORAGE_KEY);
      connectionNotice = "このブラウザのペアリングを削除しました。";
    }
  } finally {
    managing = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !isRecord(message)) return;
  // 通常タブとして開いたPopupも含め、指定した拡張UI以外には権限を与えない。
  const isPopup = sender.url === POPUP_URL && !sender.tab;
  const isSettings = sender.url === SETTINGS_URL && Number.isInteger(sender.tab?.id) && !sender.tab.incognito && sender.frameId === 0;
  if (!(isPopup && POPUP_ACTIONS.has(message.type)) && !(isSettings && SETTINGS_ACTIONS.has(message.type))) return;
  handle(message, isSettings).then(
    (value) => respond({ ok: true, value }),
    (error) => respond({ ok: false, error: error instanceof BridgeError ? error.message : "処理できませんでした。接続先またはページを確認してください。" })
  );
  return true;
});

function onTabInvalidated(tabId) {
  if (share?.tabId === tabId) stopShare("共有対象のページが変わったため停止しました。");
}
function onNavigation({ tabId, frameId }) {
  if (frameId === 0) onTabInvalidated(tabId);
}
chrome.webNavigation.onBeforeNavigate.addListener(onNavigation);
chrome.webNavigation.onCommitted.addListener(onNavigation);
chrome.webNavigation.onHistoryStateUpdated.addListener(onNavigation);
chrome.webNavigation.onReferenceFragmentUpdated.addListener(onNavigation);
chrome.tabs.onRemoved.addListener(onTabInvalidated);
chrome.tabs.onReplaced.addListener((_added, removed) => onTabInvalidated(removed));
chrome.permissions.onRemoved.addListener(({ origins }) => {
  if (!origins?.length) return;
  permissionRevision += 1;
  managementRevision += 1;
  pairingRequest?.abort();
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  disconnect(connection, "アクセス権限が取り消されたため切断しました。");
});
chrome.runtime.onStartup.addListener(() => { void reconnectIfAllowed(); });
chrome.runtime.onInstalled.addListener(() => { void reconnectIfAllowed(); });
