// Xのブックマークページのボタンから、まとめて見る専用ページを開く。
const PAGE = "src/bookmarks/bookmarks.html";

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.type !== "x-bookmarks:open") return;
  if (!Number.isInteger(sender.tab?.id) || !sender.url?.startsWith("https://x.com/")) return;
  chrome.tabs.create({ url: chrome.runtime.getURL(PAGE), index: sender.tab.index + 1, windowId: sender.tab.windowId }).then(
    () => respond({ ok: true }),
    () => respond({ ok: false })
  );
  return true;
});
