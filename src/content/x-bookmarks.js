// Xのブックマークページに「全アカウントをまとめて見る」ボタンを付け、専用ページからの読み取りと削除を中継する。
// 機能フラグ（shirafuka.features.xBookmarks）で有効・無効を切り替えられる。
(() => {
  "use strict";

  const { emit, on, el, isHydrated, theme, showNotice } = globalThis.ShirafukaXAccountUi;
  const PAGE_URL = chrome.runtime.getURL("src/bookmarks/bookmarks.html");
  // 新旧どちらのUIでも「履歴」の中にあることがある。「いいね」やフォルダーの画面には出さない。
  const PATH = /^\/i\/(?:history(?:\/bookmarks)?|bookmarks(?:\/all)?)\/?$/;
  const LIKES_TAB = '[role="tab"][aria-selected="true"][href$="/likes"]';
  const TIMEOUT_MS = 90 * 1000;

  let running = false;
  let observer = null;
  let scanTimer = null;
  let bar = null;
  let sequence = 0;
  const pending = new Map();

  function createBar() {
    const node = el("div", "shirafuka-x-account sx-bookmarks");
    const button = el("button", "", "全アカウントをまとめて見る");
    button.addEventListener("click", async (event) => {
      event.stopPropagation();
      try {
        await chrome.runtime.sendMessage({ type: "x-bookmarks:open" });
      } catch {
        showNotice("拡張機能が更新されています。Xのタブを再読み込みしてから、もう一度押してください。", { error: true });
      }
    });
    node.append(button);
    return node;
  }

  function removeBar() {
    bar?.remove();
    bar = null;
  }

  // 以前からのUIは見出しの並びを頼れないため、中央の列の右上に重ねる。
  function placeOver(column) {
    const box = column.getBoundingClientRect();
    bar.style.right = `${Math.max(8, document.documentElement.clientWidth - box.right + 56)}px`;
  }

  function scan() {
    scanTimer = null;
    if (!running) return;
    const isBookmarks = PATH.test(location.pathname) && !document.querySelector(LIKES_TAB);
    const title = isBookmarks ? document.querySelector("main header[data-page-header] h1") : null;
    const column = isBookmarks && !title ? document.querySelector('[data-testid="primaryColumn"]') : null;
    const parent = title ? title.parentElement.lastElementChild : column && document.body;
    if (!parent || parent === title) {
      removeBar();
      return;
    }
    if (title && !isHydrated()) {
      scheduleScan(300);
      return;
    }
    bar ??= createBar();
    bar.dataset.theme = theme();
    bar.classList.toggle("sx-float", !title);
    if (column) placeOver(column);
    else bar.style.right = "";
    if (bar.parentElement !== parent) parent.append(bar);
  }

  function scheduleScan(delay = 80) {
    if (scanTimer === null) scanTimer = setTimeout(scan, delay);
  }
  const onResize = () => scheduleScan();

  // ---- 専用ページとの中継 ----

  function request(message) {
    return new Promise((resolve) => {
      const requestId = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ ok: false, error: "Xのタブから応答がありません。Xのタブを再読み込みしてください。" });
      }, TIMEOUT_MS);
      pending.set(requestId, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      emit("bookmarks-request", { ...message, requestId });
    });
  }

  on("bookmarks-response", ({ requestId, ...response }) => {
    const resolve = pending.get(requestId);
    pending.delete(requestId);
    resolve?.(response);
  });

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id || message?.type !== "x-bookmarks:request") return false;
    if (sender.url?.split(/[?#]/)[0] !== PAGE_URL) return false;
    if (!running) {
      respond({ ok: false, error: "「Xのブックマークまとめ」がオフになっています。ポップアップでオンにしてください。" });
      return false;
    }
    const { action, userId, screenName, cursor, tweetId } = message;
    void request({ action, userId, screenName, cursor, tweetId }).then(respond);
    return true;
  });

  function start() {
    if (running) return;
    running = true;
    emit("bookmarks-enable", { enabled: true });
    observer = new MutationObserver(() => scheduleScan());
    observer.observe(document, { childList: true, subtree: true });
    window.addEventListener("resize", onResize);
    scheduleScan();
  }

  function stop() {
    emit("bookmarks-enable", { enabled: false });
    if (!running) return;
    running = false;
    observer.disconnect();
    window.removeEventListener("resize", onResize);
    clearTimeout(scanTimer);
    scanTimer = null;
    removeBar();
  }

  async function init() {
    ShirafukaShared.onFeaturesChanged((next) => {
      if (next.xBookmarks) start();
      else stop();
    });
    const features = await ShirafukaShared.getFeatures();
    if (features.xBookmarks) start();
    else stop();
  }

  void init();
})();
