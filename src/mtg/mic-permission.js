// 拡張機能のオリジンにマイク許可を付与するためのページ。許可を得たら直ちにトラックを止める。
const status = document.getElementById("mic-status");
const button = document.getElementById("mic-request");
const labels = { granted: "許可済みです。このページは閉じてかまいません。", denied: "拒否されています。アドレスバーのサイト設定、またはChromeの設定 › プライバシーとセキュリティ › サイトの設定 › マイク から、この拡張機能を許可してください。", prompt: "未許可です。下のボタンを押してください。" };

async function refresh() {
  try {
    const { state } = await navigator.permissions.query({ name: "microphone" });
    status.textContent = labels[state] ?? "状態を確認できません。";
    button.disabled = state === "granted";
  } catch {
    status.textContent = "状態を確認できません。";
  }
}

button.addEventListener("click", async () => {
  button.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    stream.getTracks().forEach((track) => track.stop());
  } catch {
    // 状態表示で案内する。
  }
  await refresh();
});
void refresh();
