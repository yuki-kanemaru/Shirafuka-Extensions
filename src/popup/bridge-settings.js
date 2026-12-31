import { getEndpoint, relayReachable } from "../bridge/connection.js";
import { bridgeElement as $, send, visible } from "./bridge-ui-common.js";

const endpointInput = $("endpoint");
const codeInput = $("code");
let state = null;
let confirmed = false;
let busy = false;
let refreshRequest = null;
let reachability = "";
let checkRevision = 0;

function describeState() {
  if (!confirmed) return "現在の状態を確認できません。";
  if (!state.paired) return "未ペアリング";
  return `ペアリング済み：${state.endpoint}${state.label ? `（${visible(state.label)}）` : ""}`;
}

function render() {
  let origin = "";
  try { origin = getEndpoint(endpointInput.value).origin; } catch { /* 無効な入力ではペアリングしない。 */ }
  const busyHere = busy || Boolean(state?.managing);
  $("status").textContent = describeState();
  $("reachability").textContent = confirmed && state.paired ? reachability : "";
  endpointInput.disabled = busyHere;
  codeInput.disabled = busyHere;
  $("pair").disabled = !confirmed || busyHere || !origin || !codeInput.value.trim();
  $("check").disabled = !confirmed || busyHere || !state.paired;
  $("forget").disabled = !confirmed || busyHere || !state.paired;
}

// ペアリング先の中継が応答するかを調べる。鍵やコードは送らない。
async function checkRelay() {
  const revision = ++checkRevision;
  if (!state?.paired) return;
  const endpoint = getEndpoint(state.endpoint);
  let text;
  if (!await chrome.permissions.contains({ origins: [endpoint.permission] })) {
    text = "接続先のアクセス権限がありません。「状態を確認」を押して許可してください。";
  } else {
    reachability = "中継を確認中…";
    render();
    text = await relayReachable(endpoint) ? "中継に到達できます。" : "中継に到達できません。中継の起動と接続先を確認してください。";
  }
  if (revision !== checkRevision) return;
  reachability = text;
  render();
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

async function run(callback) {
  if (busy) return;
  busy = true;
  // 前回の操作のメッセージが、別の操作の結果に見えないようにする。
  $("feedback").textContent = "";
  reachability = "";
  render();
  try {
    await callback();
  } catch (error) {
    $("feedback").textContent = error.message;
  } finally {
    // 古い問い合わせと競合していたら、その完了後に最新の状態を取り直す。
    if (refreshRequest) await refreshRequest;
    await refresh();
    busy = false;
    render();
    void checkRelay();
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
    await requestPermission(endpoint);
    codeInput.value = "";
    await send("pair", { endpoint: endpoint.origin, code });
  });
});
$("check").addEventListener("click", (event) => {
  if (!event.isTrusted || $("check").disabled) return;
  const endpoint = getEndpoint(state.endpoint);
  void run(() => requestPermission(endpoint));
});
$("forget").addEventListener("click", (event) => {
  if (!event.isTrusted || $("forget").disabled) return;
  void run(async () => {
    await send("forget");
    $("feedback").textContent = "このブラウザのペアリングを削除しました。";
  });
});
endpointInput.addEventListener("input", render);
codeInput.addEventListener("input", render);
window.addEventListener("focus", () => { void refresh(); });
void refresh().then(checkRelay);
setInterval(() => { if (!document.hidden) void refresh(); }, 1_000);
