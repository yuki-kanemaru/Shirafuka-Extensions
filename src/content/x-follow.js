// Xのプロフィールで、アカウントを切り替えずに別アカウントからフォロー・解除できるようにする。
// 機能フラグ（shirafuka.features.xFollowAccount）で有効・無効を切り替えられる。
(() => {
  "use strict";

  const { emit, on, el, isHydrated, avatar, theme, showNotice } = globalThis.ShirafukaXAccountUi;
  const STATE_TEXT = Object.freeze({
    none: "フォロー",
    following: "フォロー中",
    requested: "申請中",
    blocking: "ブロック中",
    blocked: "ブロックされています",
    error: "確認できませんでした"
  });

  let running = false;
  let observer = null;
  let scanTimer = null;
  let ui = null; // { bar, button, menu }
  let target = null; // 表示中のプロフィール { userId, screenName }。新しいUIではuserIdがnullで、一覧の取得時に調べる。
  let requestId = 0; // 古い応答を新しい一覧へ混ぜないための番号
  let busy = null; // 送信中の操作。終わるまで次の操作を受け付けない。

  // プロフィール本人のフォローボタンだけを探す。おすすめ欄のボタンは、並びとIDの両方で除外する。
  function findProfile() {
    const name = /^\/(\w{1,15})(?:\/|$)/.exec(location.pathname)?.[1].toLowerCase();
    if (!name) return null;
    for (const actions of document.querySelectorAll('[data-testid="primaryColumn"] [data-testid="userActions"]')) {
      const row = actions.parentElement;
      for (const button of row.querySelectorAll('[data-testid="placementTracking"] button[data-testid]')) {
        const userId = /^(\d+)-(?:follow|unfollow|cancel)$/.exec(button.dataset.testid)?.[1];
        const screenName = /@(\w{1,15})/.exec(button.getAttribute("aria-label") ?? "")?.[1];
        if (userId && screenName?.toLowerCase() === name) return { row, userId, screenName };
      }
    }
    return findNewProfile(name);
  }

  // 新しいUIのボタンにはIDがなく、読み上げ用の名前に相手の@IDだけが入る。
  function findNewProfile(name) {
    const found = [...document.querySelectorAll('main button[data-slot="xds-button"][aria-label*="@"]')].flatMap((button) => {
      const screenName = /@(\w{1,15})/.exec(button.getAttribute("aria-label"))?.[1];
      if (screenName?.toLowerCase() !== name || !button.textContent.trim()) return [];
      if (button.closest('article, aside, [role="link"], [role="dialog"]')) return [];
      let row = button.parentElement;
      while (row && row.tagName !== "MAIN" && !/flex$/.test(getComputedStyle(row).display)) row = row.parentElement;
      return row && row.tagName !== "MAIN" ? [{ row, userId: null, screenName, wide: true }] : [];
    });
    return found.find(({ row }) => row.contains(ui?.bar ?? null)) ?? found[0] ?? null;
  }

  function createUi() {
    const bar = el("div", "shirafuka-x-account sx-follow");
    const button = el("button", "sx-follow-open");
    button.setAttribute("aria-label", "別のアカウントでフォロー");
    button.title = "別のアカウントでフォロー";
    const menu = el("div", "sx-menu");
    menu.popover = "auto";
    menu.setAttribute("role", "group");
    menu.setAttribute("aria-label", "フォローするアカウント");
    button.popoverTargetElement = menu;
    bar.append(button, menu);
    bar.addEventListener("click", (event) => event.stopPropagation());
    menu.addEventListener("toggle", (event) => {
      if (event.newState === "open") load();
      else requestId += 1;
    });
    return { bar, button, menu };
  }

  function closeMenu() {
    if (ui?.menu.matches(":popover-open")) ui.menu.hidePopover();
  }

  function removeUi() {
    closeMenu();
    ui?.bar.remove();
    ui = null;
    target = null;
  }

  function scan() {
    scanTimer = null;
    if (!running) return;
    const found = findProfile();
    if (!found) {
      if (ui) removeUi();
      return;
    }
    // ページを移ると同じ場所が別の人のプロフィールに使い回されるため、相手が変わったら一覧を閉じる。
    if (!isSameTarget(found)) closeMenu();
    target = { userId: found.userId, screenName: found.screenName };
    if (found.wide && !isHydrated()) {
      scheduleScan(300);
      return;
    }
    ui ??= createUi();
    ui.bar.dataset.theme = theme();
    ui.bar.classList.toggle("sx-wide", found.wide === true);
    if (ui.bar.parentElement !== found.row) found.row.append(ui.bar);
  }

  const isSameTarget = ({ screenName }) => target?.screenName.toLowerCase() === screenName.toLowerCase();

  function scheduleScan(delay = 80) {
    if (scanTimer === null) scanTimer = setTimeout(scan, delay);
  }

  function place() {
    const anchor = ui.button.getBoundingClientRect();
    const box = ui.menu.getBoundingClientRect();
    const below = anchor.bottom + 6;
    const top = below + box.height <= innerHeight ? below : Math.max(8, anchor.top - box.height - 6);
    ui.menu.style.top = `${top}px`;
    ui.menu.style.left = `${Math.max(8, Math.min(anchor.right - box.width, innerWidth - box.width - 8))}px`;
  }

  function show(...nodes) {
    ui.menu.replaceChildren(...nodes);
    place();
  }

  function load() {
    if (busy) {
      show(el("p", "sx-message", "処理中です…"));
      return;
    }
    requestId += 1;
    show(el("p", "sx-message", "読み込み中…"));
    emit("follow-load", { requestId, targetId: target.userId, screenName: target.screenName });
  }

  function renderAccounts(accounts, targetId) {
    const profile = { userId: targetId, screenName: target.screenName };
    const heading = el("p", "sx-heading", "別のアカウントでフォロー");
    if (accounts.length === 0) {
      show(el("p", "sx-message", "使える別のアカウントがありません。Xのアカウントメニューから追加してください。"));
      return;
    }
    show(heading, ...accounts.map((account) => {
      const option = el("button", "sx-option");
      const names = el("span", "sx-names");
      names.append(el("div", "sx-name", account.name), el("div", "sx-sub", `@${account.screenName}`));
      const state = el("span", "sx-state", STATE_TEXT[account.state] ?? STATE_TEXT.error);
      state.dataset.state = account.state;
      if (account.state === "following") state.dataset.hover = "フォロー解除";
      option.append(avatar(account), names, state);
      option.disabled = account.state !== "none" && account.state !== "following";
      option.addEventListener("click", () => {
        if (account.state === "none") run("follow", account, profile);
        else confirmUnfollow(account, profile);
      });
      return option;
    }));
  }

  function confirmUnfollow(account, profile) {
    const message = el("p", "sx-message", `@${account.screenName} による @${profile.screenName} のフォローを解除しますか？`);
    const actions = el("div", "sx-confirm");
    const cancel = el("button", "sx-cancel", "やめる");
    const accept = el("button", "sx-danger", "解除する");
    cancel.addEventListener("click", load);
    accept.addEventListener("click", () => run("unfollow", account, profile));
    actions.append(cancel, accept);
    show(message, actions);
    cancel.focus();
  }

  function run(action, account, profile) {
    // 一覧を開いた後に別のプロフィールへ移っていたら、送らない。
    if (busy || !isSameTarget(profile)) return;
    requestId += 1;
    busy = { requestId, action, account, profile };
    show(el("p", "sx-message", "処理中です…"));
    emit("follow-run", {
      requestId,
      action,
      userId: account.userId,
      screenName: account.screenName,
      targetId: profile.userId
    });
  }

  on("follow-accounts", (detail) => {
    if (!running || !ui || detail.requestId !== requestId || !ui.menu.matches(":popover-open")) return;
    if (detail.accounts) {
      renderAccounts(detail.accounts, detail.targetId);
      return;
    }
    const message = el("p", "sx-message", `${detail.error} `);
    const retry = el("button", "sx-retry", "再試行");
    retry.addEventListener("click", load);
    message.append(retry);
    show(message);
  });

  on("follow-result", (result) => {
    if (!busy || result.requestId !== busy.requestId) return;
    const { action, account, profile } = busy;
    busy = null;
    closeMenu();
    const who = `@${account.screenName}`;
    const whom = `@${profile.screenName}`;
    const url = `https://x.com/${profile.screenName}`;
    const work = action === "follow" ? "フォロー" : "フォロー解除";
    if (result.status === "success") {
      showNotice(action === "follow" ? `${who} で ${whom} をフォローしました。` : `${who} による ${whom} のフォローを解除しました。`);
    } else if (result.status === "requested") {
      showNotice(`${who} で ${whom} にフォローを申請しました。`);
    } else if (result.status === "blocked") {
      showNotice(`${work}を止めました。${result.reason}`, { error: true });
    } else if (result.status === "failed") {
      showNotice(`${who} での${work}に失敗しました。${result.reason ?? ""}`, { error: true });
    } else {
      showNotice(`${who} での${work}の結果を確認できません。もう一度操作する前に、一覧で状態を確認してください。`, { error: true, url });
    }
  });

  function start() {
    if (running) return;
    running = true;
    emit("follow-enable", { enabled: true });
    observer = new MutationObserver(() => scheduleScan());
    observer.observe(document, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-testid", "aria-label"]
    });
    window.addEventListener("scroll", closeMenu, { passive: true });
    scheduleScan();
  }

  function stop() {
    emit("follow-enable", { enabled: false });
    if (!running) return;
    running = false;
    observer.disconnect();
    window.removeEventListener("scroll", closeMenu);
    clearTimeout(scanTimer);
    scanTimer = null;
    removeUi();
  }

  async function init() {
    ShirafukaShared.onFeaturesChanged((next) => {
      if (next.xFollowAccount) start();
      else stop();
    });
    const features = await ShirafukaShared.getFeatures();
    if (features.xFollowAccount) start();
    else stop();
  }

  void init();
})();
