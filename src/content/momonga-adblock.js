// momon-ga.com の広告（prom-sp のインフィード広告と Clickadu 系スクリプト）を取り除く。
// 機能フラグ（shirafuka.features.momongaAdHide）で有効・無効を切り替えられる。
// 広告スクリプトが後からDOMへ挿入し直すため、MutationObserverで継続的に除去する。
(() => {
  "use strict";

  // 静的HTMLに置かれた広告スロット。中身は空のscript+divで、後から広告が流し込まれる。
  // 本体の投稿カードを包む `.pop--excl`（先頭の「Porn Dude」リンク等）は対象外。
  const SLOT_SCRIPT = ".pop--excl:has(script)";
  const SLOT_PRM = ".pop--excl:has(div[id^='prm_ad_']), .pop--excl:has(div[id^='prm_ntv_'])";
  const SLOT_MEDIA = ".pop--excl:has(img.pr_ig), .pop--excl:has(a[href*='click-tag'])";
  // 広告スクリプトが生成するコンテナ。
  const GENERATED_SELECTOR = "div[id^='prm_ad_'], div[id^='prm_ntv_'], .pr_image, .pr_url";
  // 広告リンクタグそのもの（tr.dsp.promo-sp.com へのclick-tag）。
  const AD_ANCHOR_SELECTOR = "a[href*='dsp-track/click-tag'], a[href*='/click-tag?']";
  // 広告サムネイル。alt="ad" は prom-sp の仕様。
  const AD_IMAGE_SELECTOR = "img.pr_ig, img[alt='ad']";
  // ページ右下のポップアンダー等で使われる固定位置のクラス（要否によらず広告専用）。
  const FLOATING_AD_CLASS = ".c4p19";

  function isAdElement(element) {
    if (!(element instanceof Element)) return false;
    if (element.matches(GENERATED_SELECTOR)) return true;
    if (element.matches(AD_ANCHOR_SELECTOR)) return true;
    if (element.matches(AD_IMAGE_SELECTOR)) return true;
    if (element.classList?.contains("c4p19")) return true;
    // 広告配信ドメインを直接srcに持つimg
    if (element.tagName === "IMG" && /(^|\.)promo-sp\.com$/.test(new URL(element.src, location.href).hostname)) return true;
    return false;
  }

  function purgeAds(root) {
    let removed = 0;
    const targets = root instanceof Element ? [root, document] : [document];
    for (const scope of targets) {
      for (const selector of [SLOT_SCRIPT, SLOT_PRM, SLOT_MEDIA]) {
        for (const slot of scope.querySelectorAll(selector)) {
          slot.remove();
          removed++;
        }
      }
      for (const selector of [GENERATED_SELECTOR, AD_ANCHOR_SELECTOR, AD_IMAGE_SELECTOR, FLOATING_AD_CLASS]) {
        for (const element of scope.querySelectorAll(selector)) {
          element.remove();
          removed++;
        }
      }
    }
    return removed;
  }

  function purgeInsertedRoot(root) {
    // 広告スクリプトが新しく挿入したノードが広告なら除去する。
    if (root instanceof Element && isAdElement(root)) {
      root.remove();
      return 1;
    }
    if (!(root instanceof Element)) return 0;
    return purgeAds(root);
  }

  let observer = null;
  let running = false;

  function start() {
    if (running) return;
    running = true;

    purgeAds(document);

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        for (const node of mutation.addedNodes) purgeInsertedRoot(node);
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  function stop() {
    if (!running) return;
    running = false;
    observer?.disconnect();
    observer = null;
  }

  async function init() {
    if (typeof location === "undefined") return;
    if (location.hostname !== "momon-ga.com") return;

    const features = await ShirafukaShared.getFeatures();
    if (features.momongaAdHide) start();
    ShirafukaShared.onFeaturesChanged((next) => {
      if (next.momongaAdHide) start();
      else stop();
    });
  }

  void init();

  // テストから使えるよう、最小限のAPIだけ公開する。
  globalThis.ShirafukaMomongaAdBlock = Object.freeze({
    purgeAds,
    isAdElement,
    start,
    stop
  });
})();
