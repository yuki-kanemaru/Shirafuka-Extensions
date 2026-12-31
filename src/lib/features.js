// この拡張の機能フラグ。ポップアップとコンテンツスクリプトの双方から同じ既定値を参照する。
// コンテンツスクリプトはESモジュールを読み込めないため、同じ内容を src/content/shared.js に持つ。
// 両者の一致は tests/features.test.js で検証している。
export const FEATURE_KEY = "shirafuka.features";

export const FEATURE_DEFAULTS = Object.freeze({
  calendarPresets: true,
  bookwalkerAllCheck: true,
  ctrlEnterSend: true,
  pixivDirectJump: true,
  momongaAdHide: true,
  momongaReader: true,
  xPostAccount: true,
  xFollowAccount: true,
  xBookmarks: true,
  // MTGを聞かせる（試作）。録音を伴うため既定OFFで、明示的に true の場合だけ有効にする。
  mtgListen: false
});

export function normalizeFeatures(value) {
  const source = value && typeof value === "object" ? value : {};
  return {
    calendarPresets: source.calendarPresets !== false,
    bookwalkerAllCheck: source.bookwalkerAllCheck !== false,
    ctrlEnterSend: source.ctrlEnterSend !== false,
    pixivDirectJump: source.pixivDirectJump !== false,
    momongaAdHide: source.momongaAdHide !== false,
    momongaReader: source.momongaReader !== false,
    xPostAccount: source.xPostAccount !== false,
    xFollowAccount: source.xFollowAccount !== false,
    xBookmarks: source.xBookmarks !== false,
    mtgListen: source.mtgListen === true
  };
}

export async function loadFeatures() {
  const stored = await chrome.storage.sync.get(FEATURE_KEY);
  return normalizeFeatures(stored[FEATURE_KEY]);
}

export async function saveFeatures(patch) {
  const current = await loadFeatures();
  const next = normalizeFeatures({ ...current, ...patch });
  await chrome.storage.sync.set({ [FEATURE_KEY]: next });
  return next;
}
