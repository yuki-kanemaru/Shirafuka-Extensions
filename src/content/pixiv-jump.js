// pixivの外部リンク確認ページ（jump.php）を飛ばして、リンク先へそのまま移動する。
// 機能フラグ（shirafuka.features.pixivDirectJump）で有効・無効を切り替えられる。
(() => {
  "use strict";

  // jump.php の形式は `jump.php?<URLエンコードされた行き先>` と `jump.php?url=<行き先>` の2通り。
  // http/https 以外（javascript: など）は移動せず、pixivの確認ページをそのまま表示する。
  function resolveJumpTarget(search) {
    const query = String(search ?? "").replace(/^\?/, "");
    if (!query) return null;

    let raw = null;
    const params = new URLSearchParams(query);
    if (params.has("url")) {
      raw = params.get("url");
    } else {
      try {
        raw = decodeURIComponent(query.replace(/\+/g, "%20"));
      } catch {
        return null;
      }
    }

    try {
      const target = new URL(raw);
      return target.protocol === "http:" || target.protocol === "https:" ? target.href : null;
    } catch {
      return null;
    }
  }

  globalThis.ShirafukaPixivJump = Object.freeze({ resolveJumpTarget });

  async function init() {
    if (typeof location === "undefined" || !location.pathname.endsWith("/jump.php")) return;
    const target = resolveJumpTarget(location.search);
    if (!target) return;

    const features = await ShirafukaShared.getFeatures();
    if (!features.pixivDirectJump) return;

    // 履歴に確認ページを残さず、戻るボタンで元のpixivへ戻れるようにする。
    location.replace(target);
  }

  void init();
})();
