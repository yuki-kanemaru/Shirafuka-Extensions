export const bridgeElement = (name) => document.getElementById(`bridge-${name}`);

// ページや接続先の文字列に含まれる不可視の方向制御文字などを画面で明示する。
export function visible(value) {
  return value.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => `⟦U+${char.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`);
}

export async function send(action, args = {}) {
  const response = await chrome.runtime.sendMessage({ ...args, type: `bridge:${action}` });
  if (!response?.ok) throw new Error(response?.error ?? "拡張機能から応答がありません。");
  return response.value;
}

export function describeTabControl(state) {
  if (!state) return "現在の設定を確認できません。";
  if (!state.paired) return "OFF：設定を変更するには、先に接続先とペアリングしてください。";
  if (typeof state.tabControlEnabled !== "boolean" || !state.pairingId) return "現在の設定を確認できません。";
  const target = `${visible(state.endpoint)}${state.label ? `（${visible(state.label)}）` : ""}`;
  const availability = state.tabControlEnabled && state.tabControlAvailable === false ? "（現在は利用できません）" : "";
  return `${state.tabControlEnabled ? "ON" : "OFF"}${availability}：${target}`;
}

export function describeConnection(state) {
  if (state.connectionPhase === "disconnected") return state.connectionNotice || "未接続";
  const status = state.connectionPhase === "ready" ? "接続中" : "接続処理中";
  return `${status}：${state.endpoint}${state.label ? `（${visible(state.label)}）` : ""}`;
}
