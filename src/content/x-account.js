// Xの投稿欄で、アカウントを切り替えずに投稿アカウントを選べるようにする。
// 機能フラグ（shirafuka.features.xPostAccount）で有効・無効を切り替えられる。
(() => {
  "use strict";

  const Core = globalThis.ShirafukaXAccountCore;
  const PREFIX = "shirafuka-x:";
  // クラス名や表示言語に頼らず、Xが付けているdata-testidで探す。
  const COMPOSER = '[data-testid^="tweetTextarea_"][role="textbox"]';
  const AVATAR = '[data-testid^="UserAvatar-Container-"]';
  const POST_BUTTON = '[data-testid="tweetButton"], [data-testid="tweetButtonInline"]';
  const EXCLUDED_PATH = /^\/(?:messages|i\/(?:chat|grok))(?:\/|$)/;
  const RESTORE_MS = 10 * 60 * 1000;

  const ledger = Core.createLedger();
  // 投稿欄ごとの状態。返信や連続ポストのダイアログは、全体を1つの投稿欄として扱う。
  const scopes = new Map();
  let detached = []; // 画面から消えた投稿欄の選択。同じ本文の欄が戻ったら復元する。

  let running = false;
  let observer = null;
  let scanTimer = null;
  let accounts = null;
  let accountsError = null;
  let accountsLoading = false;
  let lastScope = null;
  let lastPath = null;
  let composing = false;
  let menu = null; // { state, composer, slash, items, index }
  let dismissed = null; // Escで閉じた投稿欄。「/」が消えるまで開き直さない。
  let notice = null;
  let noticeTimer = null;

  // ---- ページ側との通信 ----

  function emit(name, detail = {}) {
    document.dispatchEvent(new CustomEvent(PREFIX + name, { detail: JSON.stringify(detail) }));
  }

  function on(name, listener) {
    document.addEventListener(PREFIX + name, (event) => {
      try {
        listener(JSON.parse(event.detail || "{}"));
      } catch (error) {
        console.error("[Shirafuka] X投稿アカウント", error);
      }
    });
  }

  // ---- 投稿欄 ----

  // ダイアログは全体で1つ、それ以外は投稿ボタンを含む最小の範囲を1つの投稿欄とする。
  // ポップアップの開閉でURLが変わっても同じ範囲になるよう、URLでは判断しない。
  function scopeOf(element) {
    if (!(element instanceof Element)) return null;
    const dialog = element.closest('[role="dialog"]');
    if (dialog) return dialog;
    for (let node = element; node && node !== document.body; node = node.parentElement) {
      if (node.querySelector(COMPOSER) && node.querySelector(POST_BUTTON)) return node;
    }
    return null;
  }

  // 投稿欄の左にある自分のアイコン。範囲の外にあることもあるため、入力欄から外側へ探す。
  // 引用元は入力欄より後ろ、返信先は前にあるので、入力欄の直前にある自分のものだけを使う。
  function avatarSlot(scope) {
    const composer = composersIn(scope)[0];
    const own = accountById(Core.currentUserId(document.cookie));
    const isOwn = (slot) => {
      if (!(slot.compareDocumentPosition(composer) & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      const tweet = slot.closest('[data-testid="tweet"]');
      if (tweet && !tweet.contains(composer)) return false;
      return !own || slot.dataset.testid.toLowerCase() === `useravatar-container-${own.screenName.toLowerCase()}`;
    };
    const limit = composer.closest('[role="dialog"], main') ?? document.body;
    for (let node = composer.parentElement; node; node = node === limit ? null : node.parentElement) {
      const slot = [...node.querySelectorAll(AVATAR)].filter(isOwn).at(-1);
      if (slot) return slot;
    }
    return null;
  }

  const composersIn = (scope) => [...scope.querySelectorAll(COMPOSER)];

  // Xの編集欄（Draft.js）は、段落ごとにdata-blockの要素を持つ。
  function textOf(composer) {
    const blocks = [...composer.querySelectorAll('[data-block="true"]')];
    return blocks.length > 0 ? blocks.map((block) => block.textContent).join("\n") : composer.textContent;
  }

  // カーソルが最初の段落にあるときだけ、本文先頭からの文字数を返す。
  function caretOf(composer) {
    const selection = getSelection();
    if (!selection.isCollapsed || !selection.anchorNode) return null;
    const first = composer.querySelector('[data-block="true"]');
    if (!first?.contains(selection.anchorNode)) return null;
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(selection.anchorNode, selection.anchorOffset);
    return range.toString().length;
  }

  const slashOf = (composer) => Core.parseSlash(textOf(composer), caretOf(composer) ?? 0);
  const textsIn = (scope) => composersIn(scope).map(textOf);
  const accountById = (userId) => accounts?.find((account) => account.userId === userId) ?? null;
  const isOwnUi = (element) => Boolean(element?.closest?.(".shirafuka-x-account"));

  function el(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    if (tag === "button") node.type = "button";
    return node;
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

  function renderBar(state) {
    const selected = accountById(state.userId);
    state.bar.dataset.theme = theme();
    state.bar.dataset.selected = String(Boolean(selected));
    const text = selected ? `@${selected.screenName} で投稿` : "投稿先を選ぶ";
    state.openButton.title = selected ? text : `${text}（投稿欄の先頭で「/」でも開けます）`;
    // 未選択の間は、Xが表示している自分のアイコンをそのまま見せる。
    state.openButton.replaceChildren(...(selected ? [avatar(selected)] : []), el("span", "sx-label", text));
    state.clearButton.hidden = !selected;
  }

  function select(state, userId) {
    // 閲覧中のアカウントを選んだ場合は、X本来の投稿に任せる。
    state.userId = userId === Core.currentUserId(document.cookie) ? null : userId;
    renderBar(state);
  }

  function createState(scope) {
    const bar = el("div", "shirafuka-x-account sx-bar");
    const openButton = el("button", "sx-open");
    openButton.setAttribute("aria-haspopup", "listbox");
    const clearButton = el("button", "sx-clear", "×");
    clearButton.setAttribute("aria-label", "投稿先の選択を解除");
    const menuElement = el("div", "sx-menu");
    menuElement.popover = "manual";
    menuElement.setAttribute("role", "listbox");
    menuElement.setAttribute("aria-label", "投稿するアカウント");
    bar.append(openButton, clearButton, menuElement);

    const state = { scope, bar, openButton, clearButton, menuElement, userId: null };
    // 入力欄のフォーカスを保ち、X側のクリック処理にも渡さない。
    bar.addEventListener("mousedown", (event) => event.preventDefault());
    bar.addEventListener("click", (event) => event.stopPropagation());
    openButton.addEventListener("click", () => {
      if (menu?.state === state) closeMenu();
      else openMenu(state, composersIn(scope)[0] ?? null, null);
    });
    clearButton.addEventListener("click", () => select(state, null));
    scopes.set(scope, state);
    return state;
  }

  function scan() {
    scanTimer = null;
    if (!running) return;

    // 別のページへ移ったら、使い回される投稿欄に前の選択を残さない。
    if (!location.pathname.startsWith("/compose/")) {
      if (lastPath !== null && lastPath !== location.pathname) {
        for (const state of scopes.values()) {
          if (state.userId && state.scope.isConnected && !state.scope.matches('[role="dialog"]')) select(state, null);
        }
      }
      lastPath = location.pathname;
    }

    for (const [scope, state] of scopes) {
      if (scope.isConnected && composersIn(scope).length > 0) {
        state.texts = textsIn(scope);
        continue;
      }
      if (state.userId) detached.push({ userId: state.userId, texts: state.texts ?? [], time: Date.now() });
      if (menu?.state === state) closeMenu();
      state.bar.remove();
      scopes.delete(scope);
    }
    detached = detached.filter((entry) => Date.now() - entry.time < RESTORE_MS);

    if (EXCLUDED_PATH.test(location.pathname)) return;
    const found = [...document.querySelectorAll(COMPOSER)];
    if (found.length === 0) return;
    if (!accounts && !accountsError) {
      requestAccounts();
      return;
    }
    const current = Core.currentUserId(document.cookie);
    if (accounts && !accounts.some((account) => account.userId !== current)) return;

    for (const composer of found) {
      const scope = scopeOf(composer);
      const slot = scope && avatarSlot(scope);
      if (!slot) continue;
      let state = scopes.get(scope);
      if (state && state.bar.parentElement === slot) continue;
      if (!state) {
        state = createState(scope);
        const texts = textsIn(scope).map(Core.normalizeText).filter(Boolean);
        const index = detached.findIndex((entry) => entry.texts.some((text) => texts.includes(Core.normalizeText(text))));
        if (index >= 0) [{ userId: state.userId }] = detached.splice(index, 1);
        state.texts = textsIn(scope);
      }
      slot.append(state.bar);
      renderBar(state);
    }
  }

  function scheduleScan(delay = 80) {
    if (scanTimer === null) scanTimer = setTimeout(scan, delay);
  }

  // ---- アカウント一覧 ----

  function requestAccounts() {
    if (accountsLoading) return;
    accountsLoading = true;
    accountsError = null;
    emit("load-accounts");
  }

  function closeMenu() {
    if (!menu) return;
    const { state } = menu;
    menu = null;
    if (state.menuElement.matches(":popover-open")) state.menuElement.hidePopover();
  }

  function openMenu(state, composer, slash) {
    if (menu && menu.state !== state) closeMenu();
    const items = accounts ? Core.filterAccounts(accounts, slash?.query) : [];
    if (accounts && items.length === 0) {
      closeMenu();
      return;
    }
    const sameQuery = menu && menu.slash?.query === slash?.query;
    menu = { state, composer, slash, items, index: sameQuery ? Math.min(menu.index, items.length - 1) : 0 };
    renderMenu();
    if (!state.menuElement.isConnected) return;
    if (!state.menuElement.matches(":popover-open")) state.menuElement.showPopover();
    // 「/」で開いたときは、打っている文字を隠さないよう本文の行の下に出す。
    const line = slash && composer?.querySelector('[data-block="true"]');
    const anchor = (line || state.openButton).getBoundingClientRect();
    const box = state.menuElement.getBoundingClientRect();
    const below = anchor.bottom + 6;
    const top = below + box.height <= innerHeight ? below : Math.max(8, anchor.top - box.height - 6);
    state.menuElement.style.top = `${top}px`;
    state.menuElement.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - box.width - 8))}px`;
  }

  function renderMenu() {
    const { state, items, index } = menu;
    if (!accounts) {
      const message = el("p", "sx-message", accountsLoading ? "読み込み中…" : accountsError);
      const retry = el("button", "sx-retry", "再試行");
      retry.hidden = accountsLoading;
      retry.addEventListener("click", () => {
        requestAccounts();
        if (menu) renderMenu();
      });
      message.append(" ", retry);
      state.menuElement.replaceChildren(message);
      return;
    }
    const current = Core.currentUserId(document.cookie);
    state.menuElement.replaceChildren(...items.map((account, position) => {
      const option = el("button", "sx-option");
      option.setAttribute("role", "option");
      option.setAttribute("aria-selected", String(position === index));
      const names = el("span", "sx-names");
      const suffix = account.userId === current ? "（閲覧中）" : "";
      const name = el("div", "sx-name", account.name);
      names.append(name, el("div", "sx-sub", `@${account.screenName}${suffix}`));
      option.append(avatar(account), names);
      option.addEventListener("click", () => choose(account));
      return option;
    }));
    state.menuElement.children[index]?.scrollIntoView({ block: "nearest" });
  }

  // 「/名前」だけを消す。DOMを直接変えるとXの編集欄が壊れるため、Backspaceとして届ける。
  // 画面への反映は後から行われるので、途中経過は見ずに文字数分を送る。
  function removeSlash(composer, slash) {
    composer.focus();
    const count = Array.from(textOf(composer).slice(0, slash.length)).length;
    for (let index = 0; index < count; index += 1) {
      composer.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Backspace",
        code: "Backspace",
        keyCode: 8,
        which: 8,
        bubbles: true,
        cancelable: true,
        composed: true
      }));
    }
  }

  function choose(account) {
    const { state, composer, slash } = menu;
    closeMenu();
    if (composer?.isConnected) {
      if (slash) removeSlash(composer, slash);
      else composer.focus();
    }
    select(state, account.userId);
  }

  // ---- 入力と投稿操作 ----

  // Xの編集欄はinputイベントを出さないことがあるため、カーソルの移動も合図にする。
  function onEdit() {
    if (composing) return;
    const composer = document.activeElement?.closest(COMPOSER);
    const state = composer && scopes.get(scopeOf(composer));
    if (!state) {
      if (menu?.slash) closeMenu();
      return;
    }
    state.texts = textsIn(state.scope);
    const slash = slashOf(composer);
    if (!slash) {
      if (dismissed === composer && !/^[/／]/u.test(textOf(composer))) dismissed = null;
      if (menu?.slash) closeMenu();
    } else if (dismissed !== composer && (menu?.composer !== composer || menu.slash?.query !== slash.query)) {
      openMenu(state, composer, slash);
    }
  }

  function onComposition(event) {
    composing = event.type === "compositionstart";
    if (!composing) setTimeout(() => { if (running) onEdit(); }, 0);
  }

  function onKeyDown(event) {
    if (!event.isTrusted || event.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
      closeMenu();
      if (event.target.closest?.(COMPOSER)) recordIntent(event.target);
      return;
    }
    // 素早く消して打ち直すと空になった瞬間を検知できないため、「/」の入力でも閉じた記録を消す。
    if (event.key === "/" || event.key === "／") dismissed = null;
    if (!menu) return;
    if (event.key === "Escape") {
      if (menu.slash) dismissed = menu.composer;
      closeMenu();
    } else if (event.ctrlKey || event.metaKey || event.altKey || !accounts) {
      return;
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const step = event.key === "ArrowDown" ? 1 : -1;
      menu.index = (menu.index + step + menu.items.length) % menu.items.length;
      renderMenu();
    } else if (event.key === "Enter" || event.key === "Tab") {
      choose(menu.items[menu.index]);
    } else {
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function recordIntent(element) {
    const scope = scopeOf(element);
    if (!scope || composersIn(scope).length === 0) return;
    lastScope = scope;
    ledger.record({ scope, texts: textsIn(scope), userId: scopes.get(scope)?.userId ?? null });
  }

  function onClick(event) {
    if (isOwnUi(event.target)) return;
    closeMenu();
    const button = event.target.closest?.(POST_BUTTON);
    if (button) recordIntent(button);
  }

  function onInteract(event) {
    const scope = scopeOf(event.target);
    if (scope && scopes.has(scope)) lastScope = scope;
  }

  // ---- 送信の判断と結果 ----

  on("decide", ({ text }) => {
    if (!running) return;
    const live = [...scopes.values()]
      .filter((state) => state.userId && state.scope.isConnected)
      .map((state) => ({ scope: state.scope, texts: textsIn(state.scope), userId: state.userId }));
    const decision = ledger.decide(text, live);
    const account = accountById(decision.userId);
    if (decision.action === "send" && !account) {
      emit("answer", { action: "block", reason: "選択したアカウントが一覧にありません。" });
      return;
    }
    emit("answer", { ...decision, screenName: account?.screenName ?? null });
  });

  on("upload-target", () => {
    if (running) emit("answer", { userId: scopes.get(lastScope)?.userId ?? null });
  });

  on("accounts", (detail) => {
    if (!running) return;
    accountsLoading = false;
    accounts = detail.accounts ?? null;
    accountsError = detail.error ?? null;
    for (const state of scopes.values()) renderBar(state);
    if (menu) openMenu(menu.state, menu.composer, menu.slash);
    scheduleScan();
  });

  on("result", (result) => {
    if (!running) return;
    const who = result.screenName ? `@${result.screenName}` : "選択したアカウント";
    if (result.status === "success") {
      const scope = ledger.succeed(result.intentId);
      const state = scopes.get(scope);
      if (state?.userId === result.userId) select(state, null);
      detached = detached.filter((entry) => entry.userId !== result.userId);
      const url = `https://x.com/${result.screenName}/status/${result.tweetId}`;
      if (result.authorId && result.authorId !== result.userId) {
        showNotice(`${who} ではないアカウントから投稿された可能性があります。すぐに確認してください。`, { error: true, url });
      } else {
        showNotice(`${who} で投稿しました。`, { url });
      }
      return;
    }
    if (result.status === "blocked") ledger.release(result.intentId, result.text);
    const messages = {
      blocked: `投稿を止めました。${result.reason}`,
      failed: `${who} での投稿に失敗しました。${result.message ?? ""}`,
      unknown: `${who} での投稿結果を確認できません。再投稿する前に、投稿済みでないか確認してください。`
    };
    showNotice(messages[result.status] ?? messages.unknown, {
      error: true,
      text: result.text,
      url: result.status === "unknown" && result.screenName ? `https://x.com/${result.screenName}` : null
    });
  });

  function showNotice(message, { error = false, url = null, text = "" } = {}) {
    notice?.remove();
    clearTimeout(noticeTimer);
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

  // ---- 開始と停止 ----

  const listeners = [
    ["selectionchange", onEdit],
    ["input", onEdit],
    ["keyup", onEdit],
    ["compositionstart", onComposition],
    ["compositionend", onComposition],
    ["keydown", onKeyDown],
    ["click", onClick],
    ["focusin", onInteract],
    ["pointerdown", onInteract],
    ["drop", onInteract]
  ];

  function start() {
    if (running) return;
    running = true;
    emit("enable", { enabled: true });
    listeners.forEach(([type, listener]) => window.addEventListener(type, listener, true));
    observer = new MutationObserver(() => scheduleScan());
    observer.observe(document, { childList: true, subtree: true });
    scheduleScan();
  }

  function stop() {
    emit("enable", { enabled: false });
    if (!running) return;
    running = false;
    listeners.forEach(([type, listener]) => window.removeEventListener(type, listener, true));
    observer.disconnect();
    clearTimeout(scanTimer);
    clearTimeout(noticeTimer);
    scanTimer = null;
    closeMenu();
    notice?.remove();
    for (const state of scopes.values()) state.bar.remove();
    scopes.clear();
    ledger.clear();
    detached = [];
    accounts = null;
    accountsError = null;
    accountsLoading = false;
    lastScope = null;
    lastPath = null;
    dismissed = null;
    composing = false;
  }

  async function init() {
    ShirafukaShared.onFeaturesChanged((next) => {
      if (next.xPostAccount) start();
      else stop();
    });
    const features = await ShirafukaShared.getFeatures();
    if (features.xPostAccount) start();
    else stop();
  }

  void init();
})();
