// Xの投稿アカウント選択と別アカウントフォローで共有する、画面部品とページ側との通信。
(() => {
  "use strict";

  const PREFIX = "shirafuka-x:";
  let notice = null;
  let noticeTimer = null;

  function emit(name, detail = {}) {
    document.dispatchEvent(new CustomEvent(PREFIX + name, { detail: JSON.stringify(detail) }));
  }

  function on(name, listener) {
    document.addEventListener(PREFIX + name, (event) => {
      try {
        listener(JSON.parse(event.detail || "{}"));
      } catch (error) {
        console.error("[Shirafuka] Xのアカウント機能", error);
      }
    });
  }

  function el(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    if (tag === "button") node.type = "button";
    return node;
  }

  // 新しいUIで、画面へ部品を足してよい状態か。応答は同期で届く。
  let hydrated = false;
  on("hydration", ({ ready }) => { hydrated = ready === true; });
  function isHydrated() {
    if (!hydrated) emit("hydration-check");
    return hydrated;
  }

  function avatar(account) {
    if (!account?.avatarUrl) return el("span", "sx-blank");
    const image = el("img");
    image.src = account.avatarUrl;
    image.alt = "";
    return image;
  }

  function theme() {
    const [r, g, b, a] = (getComputedStyle(document.body).backgroundColor.match(/[\d.]+/g) ?? []).map(Number);
    if (r === undefined || a === 0) return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    return (r + g + b) / 3 < 128 ? "dark" : "light";
  }

  function clearNotice() {
    clearTimeout(noticeTimer);
    notice?.remove();
    notice = null;
  }

  function showNotice(message, { error = false, url = null, text = "" } = {}) {
    clearNotice();
    notice = el("div", "shirafuka-x-account sx-notice");
    notice.popover = "manual";
    notice.dataset.theme = theme();
    notice.dataset.kind = error ? "error" : "info";
    notice.setAttribute("role", error ? "alert" : "status");
    const actions = el("div", "sx-actions");
    if (url) {
      const link = el("a", "", "表示");
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener";
      actions.append(link);
    }
    if (error && text) {
      const copy = el("button", "", "本文をコピー");
      copy.addEventListener("click", () => {
        void navigator.clipboard.writeText(text).then(
          () => { copy.textContent = "コピーしました"; },
          () => { copy.textContent = "コピーできませんでした"; }
        );
      });
      actions.append(copy);
    }
    const current = notice;
    if (error) {
      // 失敗は見落とさないよう、閉じるまで残す。
      const close = el("button", "", "閉じる");
      close.addEventListener("click", () => current.remove());
      actions.append(close);
    }
    notice.append(el("p", "", message), actions);
    document.body.append(notice);
    notice.showPopover();
    if (!error) noticeTimer = setTimeout(() => current.remove(), 8000);
  }

  globalThis.ShirafukaXAccountUi = Object.freeze({ emit, on, el, isHydrated, avatar, theme, showNotice, clearNotice });
})();
