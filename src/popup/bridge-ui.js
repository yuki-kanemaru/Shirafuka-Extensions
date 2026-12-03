import { bridgeElement as $, describeConnection, send, visible } from "./bridge-ui-common.js";

const approvalBox = $("approval");
let activeTab = null;
let state = null;
let busy = false;
let refreshing = false;
let stateConfirmed = false;
let renderedNonce = null;

function button(text, run) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = text;
  node.addEventListener("click", (event) => {
    if (event.isTrusted) run();
  });
  return node;
}

function addData(caption, value, node = "p") {
  const heading = document.createElement("h3");
  heading.textContent = caption;
  const data = document.createElement(node);
  data.className = "bridge-data";
  data.dir = "ltr";
  data.textContent = visible(value);
  approvalBox.append(heading, data);
}

function renderApproval() {
  const approval = state?.approval;
  const valid = approval && Date.now() < approval.deadline;
  const nonce = valid ? approval.nonce : null;
  if (renderedNonce !== nonce) {
    approvalBox.replaceChildren();
    approvalBox.hidden = !valid;
    renderedNonce = nonce;
    if (valid) {
      const title = document.createElement("h2");
      title.textContent = approval.action === "fill" ? "入力の承認（送信しません）" : "ページ内操作の承認";
      approvalBox.append(title);
      const countdown = document.createElement("p");
      countdown.className = "approval-countdown note";
      approvalBox.append(countdown);
      addData("対象URL", approval.url);
      addData("対象のラベル（ページの表示内容）", approval.label);
      if (approval.action === "fill") addData("入力する全文", approval.text, "pre");
      const actions = document.createElement("div");
      actions.className = "bridge-actions";
      const decide = (action) => () => {
        if (stateConfirmed && Date.now() < approval.deadline) void run(() => send(action, { nonce, shareId: approval.shareId }));
      };
      actions.append(button("拒否", decide("reject")), button("この操作だけ承認", decide("approve")));
      approvalBox.append(actions);
    }
  }
  if (valid) approvalBox.querySelector(".approval-countdown").textContent = `承認期限まで約 ${Math.ceil((approval.deadline - Date.now()) / 1000)} 秒`;
  for (const control of approvalBox.querySelectorAll("button")) control.disabled = busy || !valid || !stateConfirmed;
}

function render() {
  const connected = state?.connectionPhase === "ready";
  const share = state?.share;
  const canShare = Boolean(activeTab?.id && !activeTab.incognito && !activeTab.pendingUrl && /^https?:\/\//.test(activeTab.url ?? ""));
  $("status").textContent = !stateConfirmed
    ? "現在の接続状態を確認できません。共有を停止することはできます。"
    : describeConnection(state);
  $("target").textContent = share
    ? `${!stateConfirmed ? "最後に確認した共有先" : share.phase === "shared" ? `共有中（残り約 ${Math.max(0, Math.ceil((share.expiresAt - Date.now()) / 1000))} 秒）` : "共有の開始を確認中"}：${visible(share.url)}`
    : [canShare ? `共有候補：${visible(activeTab.url)}` : "共有できるページが表示されていません。", state?.shareNotice].filter(Boolean).join("\n");
  $("command-notice").textContent = stateConfirmed ? state.commandNotice ?? "" : "";
  $("share").hidden = Boolean(share);
  $("share").disabled = busy || !stateConfirmed || !connected || !canShare;
  $("stop").hidden = stateConfirmed && !share;
  // 停止ボタンは承認処理や状態取得と独立して使用できる。
  $("stop").disabled = false;
  renderApproval();
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    state = await send("state");
    stateConfirmed = true;
  } catch {
    stateConfirmed = false;
  } finally {
    refreshing = false;
    render();
  }
}

async function run(callback) {
  if (busy) return;
  busy = true;
  $("feedback").textContent = "";
  render();
  try { await callback(); } catch (error) { $("feedback").textContent = error.message; }
  finally {
    busy = false;
    await refresh();
    render();
  }
}

$("open-settings").addEventListener("click", (event) => {
  event.preventDefault();
  if (!event.isTrusted) return;
  void chrome.tabs.create({ url: chrome.runtime.getURL("src/popup/bridge-settings.html") }).catch(() => {
    $("feedback").textContent = "接続設定タブを開けませんでした。";
  });
});
$("share").addEventListener("click", (event) => {
  if (event.isTrusted && !$("share").disabled) void run(() => send("share", { connectionId: state.connectionId, tabId: activeTab.id, url: activeTab.url }));
});
$("stop").addEventListener("click", async (event) => {
  if (!event.isTrusted) return;
  try {
    await send("stop");
    $("feedback").textContent = "共有停止を確認しました。";
  } catch {
    $("feedback").textContent = "共有停止を確認できません。再度お試しください。";
  }
  await refresh();
});

void chrome.tabs.query({ active: true, currentWindow: true }).then(([tab]) => { activeTab = tab; render(); }, () => {});
void refresh();
setInterval(() => { void refresh(); }, 500);
