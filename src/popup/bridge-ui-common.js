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
