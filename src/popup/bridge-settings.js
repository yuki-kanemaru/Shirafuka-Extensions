import { getEndpoint } from "../bridge/connection.js";
import { bridgeElement as $, describeConnection, describeTabControl, send } from "./bridge-ui-common.js";

const endpointInput = $("endpoint");
const codeInput = $("code");
const tabControl = $("tab-control");
const tabOrigins = ["http://*/*", "https://*/*"];
let state = null;
let confirmed = false;
let busy = false;
let refreshRequest = null;

function render() {
  let origin = "";
  try { origin = getEndpoint(endpointInput.value).origin; } catch { /* 無効な入力では接続しない。 */ }
  const ready = state?.connectionPhase === "ready";
  const connecting = state?.connectionPhase === "connecting" || state?.connectionPhase === "auth";
  const busyHere = busy || Boolean(state?.managing);
  const hasShare = Boolean(state?.activeShare);
  $("status").textContent = confirmed ? describeConnection(state) : "現在の接続状態を確認できません。";
  $("sharing").textContent = confirmed && hasShare ? "共有が進行中です。切断すると共有も止まります。" : "";
  endpointInput.disabled = busyHere || hasShare;
  codeInput.disabled = busyHere || hasShare;
  $("pair").disabled = !confirmed || busyHere || hasShare || !origin || !codeInput.value.trim();
  $("connect").disabled = !confirmed || busyHere || !state.paired || origin !== state.endpoint || ready || connecting;
  $("disconnect").disabled = busyHere || (confirmed && !ready && !connecting);
  $("forget").disabled = !confirmed || busyHere || !state.paired;
  tabControl.checked = state?.tabControlEnabled === true;
  tabControl.disabled = !confirmed || busyHere || !state?.paired || !state.pairingId || typeof state.tabControlEnabled !== "boolean";
  $("tab-control-status").textContent = describeTabControl(confirmed ? state : null);
}

function refresh() {
  if (refreshRequest) return refreshRequest;
  refreshRequest = send("state").then((nextState) => {
    if (!state) endpointInput.value = nextState.endpoint;
    state = nextState;
    confirmed = true;
  }, () => { confirmed = false; }).finally(() => {
    refreshRequest = null;
    render();
  });
  return refreshRequest;
}

async function run(callback, feedbackName = "feedback") {
  if (busy) return;
  busy = true;
  // 前回の操作のメッセージが、別の操作の結果に見えないようにする。
  $("feedback").textContent = "";
  $("tab-control-feedback").textContent = "";
  render();
  try {
    await callback();
  } catch (error) {
    $(feedbackName).textContent = error.message;
  } finally {
    // 古い問い合わせと競合していたら、その完了後に最新の状態を取り直す。
    if (refreshRequest) await refreshRequest;
    await refresh();
    busy = false;
    render();
  }
}

async function requestPermission(endpoint) {
  // Chromium の許可ダイアログでフォーカスを失っても、設定タブは閉じない。
  if (!await chrome.permissions.request({ origins: [endpoint.permission] })) {
    throw new Error("接続先のアクセス許可がありません。");
  }
}

$("pair-form").addEventListener("submit", (event) => {
  event.preventDefault();
  if (!event.isTrusted || $("pair").disabled) return;
  const endpoint = getEndpoint(endpointInput.value);
  const code = codeInput.value;
  void run(async () => {
    const autoTabs = $("enable-on-pair").checked;
    const allowed = await chrome.permissions.request({ origins: autoTabs ? tabOrigins : [endpoint.permission] });
    if (!allowed && !await chrome.permissions.contains({ origins: [endpoint.permission] })) {
      throw new Error("接続に必要な権限がありません。ペアリングは実行していません。");
    }
    codeInput.value = "";
    await send("pair", { endpoint: endpoint.origin, code, autoTabs: autoTabs && allowed });
  });
});
$("connect").addEventListener("click", (event) => {
  if (!event.isTrusted || $("connect").disabled) return;
  const endpoint = getEndpoint(endpointInput.value);
  void run(async () => {
    await requestPermission(endpoint);
    await send("connect", { endpoint: endpoint.origin });
  });
});
for (const action of ["disconnect", "forget"]) {
  $(action).addEventListener("click", (event) => {
    if (event.isTrusted && !$(action).disabled) void run(() => send(action));
  });
}
tabControl.addEventListener("click", (event) => {
  if (!event.isTrusted || tabControl.disabled) {
    event.preventDefault();
    return;
  }
  const enabled = tabControl.checked;
  const { pairingId } = state;
  void run(async () => {
    // 信頼済みのクリック中に、両方の権限を一度のダイアログで求める。
    if (enabled && !await chrome.permissions.request({ origins: tabOrigins })) {
      throw new Error("サイトへのアクセスが許可されなかったため、タブ利用を有効にしませんでした。");
    }
    // OFFはアクセス許可を削除せず、ペアリングの設定をすぐに変更する。
    await send("set-tab-control", { enabled, pairingId });
  }, "tab-control-feedback");
});
endpointInput.addEventListener("input", render);
codeInput.addEventListener("input", render);
window.addEventListener("focus", () => { void refresh(); });
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 1_000);
