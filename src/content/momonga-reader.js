// momon-ga.com の作品ページに BOOK☆WALKER 風の横読みビューアを追加する。
// 機能フラグ（shirafuka.features.momongaReader）で有効・無効を切り替えられる。
(() => {
  "use strict";

  const KEY_AUTO = "mga-hreader-auto";
  const KEY_RTL = "mga-hreader-rtl";
  const KEY_SPREAD = "mga-hreader-spread";
  const KEY_FIT = "mga-hreader-fit";
  const KEY_ANIM = "mga-hreader-anim";
  const STYLE_ID = "mga-hreader-style";
  const progressKey = () => "mga-hreader-progress:" + location.pathname;

  const CSS = `
  #mga-hreader { position: fixed; inset: 0; z-index: 2147483000; background: #0d0d0d;
                 display: flex; flex-direction: column; font-family: system-ui, sans-serif;
                 color: #ddd; user-select: none; }
  #mga-hreader[hidden] { display: none !important; }
  #mga-hreader .mga-stage { position: relative; flex: 1; overflow: hidden; touch-action: pan-y; cursor: grab; }
  #mga-hreader .mga-track { display: flex; height: 100%; width: 100%;
                transition: transform .28s cubic-bezier(.25,.1,.25,1); will-change: transform; }
  #mga-hreader.mga-no-anim .mga-track { transition: none !important; }
  #mga-hreader .mga-slot { flex: 0 0 100%; width: 100%; height: 100%; display: flex;
                justify-content: center; overflow: hidden; }
  #mga-hreader.mga-fit-width .mga-slot { overflow-y: auto; }
  #mga-hreader .mga-cell { flex: 1 1 0; min-width: 0; height: 100%; display: flex;
                justify-content: center; align-items: center; }
  #mga-hreader.mga-fit-width .mga-cell { align-items: flex-start; }
  #mga-hreader img.mga-page { max-width: 100%; max-height: 100%; width: auto; height: auto;
                display: block; background: #000; }
  #mga-hreader.mga-fit-width img.mga-page { width: 100%; max-height: none; }
  #mga-hreader.mga-rtl .mga-slot, #mga-hreader.mga-rtl .mga-cell { flex-direction: row-reverse; }

  #mga-hreader .mga-zone { position: absolute; top: 0; bottom: 0; width: 50%; cursor: pointer; }
  #mga-hreader .mga-zone.left { left: 0; }
  #mga-hreader .mga-zone.right { right: 0; }
  #mga-hreader .mga-hint { position: absolute; top: 50%; transform: translateY(-50%);
                font-size: 34px; color: rgba(255,255,255,.75); padding: 8px 14px; opacity: 0;
                transition: opacity .2s; pointer-events: none; }
  #mga-hreader .mga-hint.left { left: 6px; }
  #mga-hreader .mga-hint.right { right: 6px; }
  #mga-hreader .mga-zone:hover + .mga-hint,
  #mga-hreader .mga-zone.left:hover ~ .mga-hint.left,
  #mga-hreader .mga-zone.right:hover ~ .mga-hint.right { opacity: 1; }

  #mga-hreader .mga-bar { display: flex; align-items: center; gap: 10px; padding: 8px 14px;
                background: #161616; border-top: 1px solid #2a2a2a; }
  #mga-hreader .mga-title { font-size: 13px; color: #aaa; white-space: nowrap; overflow: hidden;
                text-overflow: ellipsis; max-width: 26vw; }
  #mga-hreader .mga-slider { flex: 1; accent-color: #e8912d; }
  #mga-hreader .mga-label { font-size: 13px; white-space: nowrap; min-width: 90px; text-align: center; }
  #mga-hreader button.mga-btn { background: #262626; color: #ddd; border: 1px solid #3a3a3a;
                border-radius: 6px; padding: 5px 10px; font-size: 12px; cursor: pointer; white-space: nowrap; }
  #mga-hreader button.mga-btn:hover { background: #333; }
  #mga-hreader button.mga-btn.close { font-size: 14px; }
  #mga-hreader .mga-auto-label { font-size: 12px; color: #aaa; display: flex; align-items: center;
                gap: 4px; white-space: nowrap; cursor: pointer; }

  #mga-open-btn { position: fixed; right: 18px; bottom: 18px; z-index: 2147482000;
                background: #e8912d; color: #fff; border: none; border-radius: 24px;
                padding: 10px 18px; font-size: 13px; font-weight: bold; cursor: pointer;
                box-shadow: 0 2px 8px rgba(0,0,0,.4); font-family: system-ui, sans-serif; }
  #mga-open-btn:hover { background: #f0a04a; }
  `;

  const LS = {
    get(key, fallback) {
      try {
        const value = localStorage.getItem(key);
        return value === null ? fallback : JSON.parse(value);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
      } catch {
        // ストレージが使えない環境では無視する。
      }
    }
  };

  function isTargetSite(loc = typeof location !== "undefined" ? location : null) {
    return Boolean(loc && loc.hostname === "momon-ga.com");
  }

  /* ---------- ページ画像の収集 ---------- */
  function collectPages(doc = document) {
    const root = doc.querySelector?.("#post-hentai") || doc.body;
    if (!root || typeof root.querySelectorAll !== "function") return [];
    const imgs = [...root.querySelectorAll('img[src*="/galleries/"]')];
    const srcs = [];
    const seen = new Set();
    for (const img of imgs) {
      // 本編画像は alt に「Nページ」が入る。サムネ（関連作品など）は対象外。
      if (img.alt && /ページ$/.test(img.alt.trim()) && img.src && !seen.has(img.src)) {
        seen.add(img.src);
        srcs.push(img.src);
      }
    }
    return srcs;
  }

  /* ---------- ビュー（単ページ / 見開き）構成 ---------- */
  // spread: [p1], [p2,p3], [p4,p5]... （表紙を1枚で）
  function buildViews(spreadOrCount, maybeSpread) {
    const isBoolFirst = typeof spreadOrCount === "boolean";
    const pageCount = isBoolFirst ? collectPages().length : Number(spreadOrCount) || 0;
    const spread = isBoolFirst ? spreadOrCount : Boolean(maybeSpread);
    const views = [];
    if (pageCount <= 0) return views;
    if (spread) {
      views.push([0]);
      for (let i = 1; i < pageCount; i += 2) {
        views.push(i + 1 < pageCount ? [i, i + 1] : [i]);
      }
    } else {
      for (let i = 0; i < pageCount; i++) views.push([i]);
    }
    return views;
  }

  let running = false;
  let viewerOpen = false;
  let cleanup = null;

  function isOpen() {
    return viewerOpen;
  }

  function start({ autoOpen = false } = {}) {
    if (running) return false;
    if (!isTargetSite()) return false;
    if (typeof document.createElement !== "function" || typeof document.body?.appendChild !== "function") {
      return false;
    }
    if (document.getElementById?.("mga-open-btn") || document.getElementById?.("mga-hreader")) {
      return false;
    }

    const pages = collectPages(document);
    if (pages.length < 2) return false; // 本編ページがない場合は何もしない

    running = true;
    const title = (document.querySelector?.("h1") || {}).textContent || document.title || "";

    const state = {
      open: false,
      rtl: LS.get(KEY_RTL, true),          // 日本語漫画の既定: 右から左
      spread: LS.get(KEY_SPREAD, false),
      fit: LS.get(KEY_FIT, "contain"),     // 'contain' | 'width'
      anim: LS.get(KEY_ANIM, "slide") === "instant" ? "instant" : "slide", // 'slide' | 'instant'
      views: [],
      viewIdx: 0,
      wheelAcc: 0
    };

    let styleEl = null;
    if (document.head && typeof document.head.appendChild === "function" && !document.getElementById?.(STYLE_ID)) {
      styleEl = document.createElement("style");
      styleEl.id = STYLE_ID;
      styleEl.textContent = CSS;
      document.head.appendChild(styleEl);
    }

    const openBtn = document.createElement("button");
    openBtn.id = "mga-open-btn";
    openBtn.type = "button";
    openBtn.textContent = "📖 横読みで読む";
    document.body.appendChild(openBtn);

    const viewer = document.createElement("div");
    viewer.id = "mga-hreader";
    viewer.hidden = true;
    viewer.innerHTML = `
      <div class="mga-stage">
        <div class="mga-track"></div>
        <div class="mga-zone left" title="クリックでページ送り"></div>
        <div class="mga-zone right" title="クリックでページ送り"></div>
        <div class="mga-hint left">❮</div>
        <div class="mga-hint right">❯</div>
      </div>
      <div class="mga-bar">
        <button type="button" class="mga-btn close" title="閉じる (Esc)">✕</button>
        <span class="mga-title"></span>
        <button type="button" class="mga-btn nav-prev" title="戻る">‹ 前へ</button>
        <input type="range" class="mga-slider" min="1" max="${pages.length}" step="1">
        <button type="button" class="mga-btn nav-next" title="進む">次へ ›</button>
        <span class="mga-label"></span>
        <button type="button" class="mga-btn dir"></button>
        <button type="button" class="mga-btn spread-btn"></button>
        <button type="button" class="mga-btn fit-btn"></button>
        <button type="button" class="mga-btn anim-btn" title="ページ切替の演出（スライド / 即時切替）"></button>
        <label class="mga-auto-label"><input type="checkbox" class="mga-auto-chk">次回から自動で横読み</label>
      </div>`;
    document.body.appendChild(viewer);

    const $ = (selector) => viewer.querySelector(selector);
    const stage = $(".mga-stage");
    const track = $(".mga-track");
    const slider = $(".mga-slider");
    const label = $(".mga-label");
    const autoCheckbox = $(".mga-auto-chk");

    autoCheckbox.checked = Boolean(LS.get(KEY_AUTO, false));
    autoCheckbox.addEventListener("change", (event) => {
      LS.set(KEY_AUTO, event.target.checked);
    });

    function visualIndex() {
      return state.rtl ? state.views.length - 1 - state.viewIdx : state.viewIdx;
    }

    /* ---------- 描画 ---------- */
    function render(keepPage) {
      const prevPages = state.views.length ? state.views[state.viewIdx] || [0] : [keepPage || 0];
      const focus = keepPage !== undefined ? keepPage : prevPages[0];
      state.views = buildViews(pages.length, state.spread);
      viewer.classList.toggle("mga-rtl", state.rtl);
      viewer.classList.toggle("mga-fit-width", state.fit === "width");
      viewer.classList.toggle("mga-no-anim", state.anim === "instant");

      track.innerHTML = "";
      // RTL時は右端が1ページ目になるよう逆順で配置し、visualIndex() と位置を一致させる。
      const orderedViews = state.rtl ? [...state.views].reverse() : state.views;
      orderedViews.forEach((view) => {
        const slot = document.createElement("div");
        slot.className = "mga-slot";
        view.forEach((pageIndex) => {
          const cell = document.createElement("div");
          cell.className = "mga-cell";
          const img = document.createElement("img");
          img.className = "mga-page";
          img.src = pages[pageIndex];
          img.alt = `${pageIndex + 1}ページ`;
          img.draggable = false;
          cell.appendChild(img);
          slot.appendChild(cell);
        });
        track.appendChild(slot);
      });

      let idx = state.views.findIndex((view) => view.includes(focus));
      if (idx < 0) idx = 0;
      state.viewIdx = idx;
      updateTransform(false);
      updateBar();
      preload();
    }

    function updateTransform(animate = true) {
      const shouldAnimate = animate && state.anim !== "instant";
      track.style.transition = shouldAnimate ? "" : "none";
      const vi = visualIndex();
      track.style.transform = `translateX(${-vi * 100}%)`;
      if (!shouldAnimate && state.anim !== "instant" && typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          track.style.transition = "";
        });
      }
    }

    function updateBar() {
      const cur = state.views[state.viewIdx] || [0];
      const txt = cur.map((pageIndex) => pageIndex + 1).join("・");
      label.textContent = `${txt} / ${pages.length}`;
      slider.value = String(cur[0] + 1);
      $(".dir").textContent = state.rtl ? "右→左" : "左→右";
      $(".spread-btn").textContent = state.spread ? "見開き" : "単ページ";
      $(".fit-btn").textContent = state.fit === "width" ? "幅合わせ" : "縦横合わせ";
      $(".anim-btn").textContent = state.anim === "instant" ? "即時切替" : "スライド";
    }

    function preload() {
      if (typeof Image !== "function") return;
      const cur = state.views[state.viewIdx] || [0];
      const from = cur[0] - 4;
      const to = cur[cur.length - 1] + 4;
      for (let p = Math.max(0, from); p <= Math.min(pages.length - 1, to); p++) {
        const img = new Image();
        img.src = pages[p];
      }
    }

    function saveProgress() {
      const cur = state.views[state.viewIdx] || [0];
      LS.set(progressKey(), cur[0]);
    }

    /* ---------- ナビゲーション ---------- */
    function goTo(viewIdx, animate = true) {
      state.viewIdx = Math.max(0, Math.min(state.views.length - 1, viewIdx));
      updateTransform(animate);
      updateBar();
      saveProgress();
      preload();
    }
    const next = () => goTo(state.viewIdx + 1);
    const prev = () => goTo(state.viewIdx - 1);

    /* ---------- 開閉 ---------- */
    function openViewer() {
      if (state.open) return;
      state.open = true;
      viewerOpen = true;
      viewer.hidden = false;
      openBtn.style.display = "none";
      if (document.documentElement?.style) {
        document.documentElement.style.overflow = "hidden";
      }
      $(".mga-title").textContent = title;

      const savedPage = LS.get(progressKey(), 0);
      render(savedPage);
      if (savedPage > 0) {
        const idx = state.views.findIndex((view) => view.includes(savedPage));
        if (idx > 0) goTo(idx, false);
      }
    }

    function closeViewer() {
      if (!state.open) return;
      state.open = false;
      viewerOpen = false;
      viewer.hidden = true;
      openBtn.style.display = "";
      if (document.documentElement?.style) {
        document.documentElement.style.overflow = "";
      }
      saveProgress();
    }

    /* ---------- イベント ---------- */
    openBtn.addEventListener("click", openViewer);
    $(".close").addEventListener("click", closeViewer);
    $(".nav-prev").addEventListener("click", prev);
    $(".nav-next").addEventListener("click", next);

    slider.addEventListener("input", () => {
      const pageIndex = parseInt(slider.value, 10) - 1;
      const idx = state.views.findIndex((view) => view.includes(pageIndex));
      if (idx >= 0) goTo(idx);
    });

    $(".dir").addEventListener("click", () => {
      state.rtl = !state.rtl;
      LS.set(KEY_RTL, state.rtl);
      render();
    });
    $(".spread-btn").addEventListener("click", () => {
      state.spread = !state.spread;
      LS.set(KEY_SPREAD, state.spread);
      render();
    });
    $(".fit-btn").addEventListener("click", () => {
      state.fit = state.fit === "width" ? "contain" : "width";
      LS.set(KEY_FIT, state.fit);
      render();
    });
    $(".anim-btn").addEventListener("click", () => {
      state.anim = state.anim === "instant" ? "slide" : "instant";
      LS.set(KEY_ANIM, state.anim);
      viewer.classList.toggle("mga-no-anim", state.anim === "instant");
      track.style.transition = state.anim === "instant" ? "none" : "";
      updateBar();
    });

    function onKeyDown(event) {
      if (!state.open) return;
      if (event.key === "Escape") {
        closeViewer();
        return;
      }
      if (event.target && /^(INPUT|TEXTAREA)$/.test(event.target.tagName)) return;
      switch (event.key) {
        case "ArrowLeft":
          state.rtl ? next() : prev();
          break;
        case "ArrowRight":
          state.rtl ? prev() : next();
          break;
        case " ":
        case "PageDown":
          event.preventDefault();
          next();
          break;
        case "PageUp":
          event.preventDefault();
          prev();
          break;
        case "Home":
          goTo(0);
          break;
        case "End":
          goTo(state.views.length - 1);
          break;
      }
    }
    document.addEventListener("keydown", onKeyDown);

    // ホイール: 縦ホイールでページ送り（幅合わせ時は画像内スクロールを優先）
    stage.addEventListener(
      "wheel",
      (event) => {
        if (!state.open) return;
        const slot = track.children[visualIndex()];
        if (state.fit === "width" && slot && slot.scrollHeight > slot.clientHeight + 4) {
          const atTop = slot.scrollTop <= 0;
          const atBottom = slot.scrollTop + slot.clientHeight >= slot.scrollHeight - 4;
          if ((event.deltaY > 0 && !atBottom) || (event.deltaY < 0 && !atTop)) return;
        }
        event.preventDefault();
        state.wheelAcc += event.deltaY;
        if (Math.abs(state.wheelAcc) >= 100) {
          state.wheelAcc > 0 ? next() : prev();
          state.wheelAcc = 0;
        }
      },
      { passive: false }
    );

    // ドラッグ / スワイプ / タップ
    let drag = null;
    function viewOffset() {
      return visualIndex() * stage.clientWidth;
    }

    stage.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      drag = { x: event.clientX, base: viewOffset(), moved: false };
      track.style.transition = "none";
      try {
        stage.setPointerCapture(event.pointerId);
      } catch {
        // ポインタキャプチャ不可時はそのまま処理する。
      }
    });

    stage.addEventListener("pointermove", (event) => {
      if (!drag) return;
      const dx = event.clientX - drag.x;
      if (Math.abs(dx) > 8) drag.moved = true;
      track.style.transform = `translateX(${-drag.base + dx}px)`;
    });

    function endDrag(event) {
      if (!drag) return;
      const dx = event.clientX - drag.x;
      track.style.transition = "";
      if (drag.moved && Math.abs(dx) > Math.min(80, stage.clientWidth * 0.15)) {
        // 左ドラッグ=右側を見る, 右ドラッグ=左側を見る
        dx < 0 ? (state.rtl ? prev() : next()) : state.rtl ? next() : prev();
      } else if (!drag.moved) {
        // タップ: 左半分 / 右半分でページ送り（RTLでは左半分=次へ）
        const mid = stage.getBoundingClientRect().left + stage.clientWidth / 2;
        event.clientX < mid ? (state.rtl ? next() : prev()) : state.rtl ? prev() : next();
      } else {
        updateTransform();
      }
      drag = null;
    }

    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("pointercancel", () => {
      if (drag) {
        track.style.transition = "";
        updateTransform();
        drag = null;
      }
    });

    cleanup = () => {
      closeViewer();
      document.removeEventListener?.("keydown", onKeyDown);
      openBtn.remove?.();
      viewer.remove?.();
      styleEl?.remove?.();
      cleanup = null;
      running = false;
    };

    if (autoOpen && LS.get(KEY_AUTO, false)) {
      openViewer();
    }

    return true;
  }

  function stop() {
    if (!running || !cleanup) return false;
    cleanup();
    return true;
  }

  async function init() {
    if (!isTargetSite()) return;
    const features = await ShirafukaShared.getFeatures();
    if (features.momongaReader) start({ autoOpen: true });
    ShirafukaShared.onFeaturesChanged((next) => {
      if (next.momongaReader) start({ autoOpen: false });
      else stop();
    });
  }

  void init();

  // テストから使えるよう、最小限のAPIだけ公開する。
  globalThis.ShirafukaMomongaReader = Object.freeze({
    collectPages,
    buildViews,
    start,
    stop,
    isOpen
  });
})();
