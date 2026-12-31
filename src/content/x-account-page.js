// Xのページ側（MAIN world）で動き、選択されたアカウントとしての投稿・フォローと、ブックマークの読み取り・削除を行う。
// 認証ヘッダーはX自身の通信からメモリ上で借りるだけで、保存もページ外への送信もしない。
(() => {
  "use strict";

  const Net = globalThis.ShirafukaXAccountNet;
  delete globalThis.ShirafukaXAccountNet;

  const PREFIX = "shirafuka-x:";
  const AUTH_WAIT_MS = 8000;
  const CHECK_TIMEOUT_MS = 10000;
  const nativeFetch = window.fetch;
  const { open: nativeOpen, send: nativeSend, setRequestHeader: nativeSetHeader } = XMLHttpRequest.prototype;

  let enabled = null; // 設定を受け取るまではnull。通信への介入はtrueのときだけ行う。
  let followEnabled = null;
  let bookmarksEnabled = null;
  let followBusy = false;
  let authorization = null;
  let authWaiters = [];
  let viewerPath = null;
  const requests = new WeakMap();
  const mediaOwners = new Map();

  function emit(name, detail = {}) {
    document.dispatchEvent(new CustomEvent(PREFIX + name, { detail: JSON.stringify(detail) }));
  }

  function on(name, listener) {
    document.addEventListener(PREFIX + name, (event) => {
      let detail = {};
      try {
        detail = JSON.parse(event.detail || "{}");
      } catch {
        return;
      }
      listener(detail);
    });
  }

  // CustomEventは同期で届くため、送信の直前に隔離側の判断を受け取れる。
  let answer = null;
  on("answer", (detail) => { answer = detail; });
  function ask(name, detail) {
    answer = null;
    emit(name, detail);
    const result = answer;
    answer = null;
    return result;
  }

  function waitForAuthorization() {
    if (authorization) return Promise.resolve();
    return new Promise((resolve, reject) => {
      authWaiters.push(resolve);
      setTimeout(() => reject(new Error("Xの準備ができていません。少し待ってから再試行してください。")), AUTH_WAIT_MS);
    });
  }

  // いずれかの機能が使う間（設定を受け取る前も含む）だけ、認証ヘッダーを持つ。
  const needsAuthorization = () => enabled !== false || followEnabled !== false || bookmarksEnabled !== false;
  function releaseAuthorization() {
    if (!needsAuthorization()) authorization = null;
  }

  const viewingUserId = () => /(?:^|;\s*)twid=(?:"?)u%3D(\d+)/.exec(document.cookie)?.[1] ?? null;

  // bodyを渡したときだけPOSTする。応答の成否は呼び出し側で判断する。
  async function apiSend(path, userId = null, body = undefined, type = "application/x-www-form-urlencoded") {
    await waitForAuthorization();
    const csrf = /(?:^|;\s*)ct0=([^;]+)/.exec(document.cookie)?.[1];
    if (!csrf) throw new Error("Xのログイン状態を確認できませんでした。");
    const headers = {
      authorization,
      "x-csrf-token": csrf,
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "no"
    };
    if (userId) headers[Net.MULTI_USER_HEADER] = userId;
    if (body) headers["content-type"] = type;
    return nativeFetch.call(window, `/i/api${path}`, {
      method: body ? "POST" : "GET",
      body,
      headers,
      credentials: "include",
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS)
    });
  }

  async function apiGet(path, userId = null) {
    const response = await apiSend(path, userId);
    if (!response.ok) throw new Error(`Xから取得できませんでした（HTTP ${response.status}）。`);
    return response.json();
  }

  async function loadAccounts() {
    try {
      const accounts = Net.parseAccounts(await apiGet("/1.1/account/multi/list.json"));
      if (!accounts) throw new Error("アカウント一覧の形式が変わっています。");
      emit("accounts", { accounts });
    } catch (error) {
      emit("accounts", { error: error?.message || "アカウント一覧を取得できませんでした。" });
    }
  }

  // 本人確認用の問い合わせ（Viewer）のIDはXの更新で変わるため、読み込み済みのコードから得る。
  async function getViewerPath() {
    if (viewerPath) return viewerPath;
    const script = [...document.scripts].find((node) => /\/client-web\/main\.[^/]+\.js$/.test(node.src));
    if (script) {
      const response = await nativeFetch.call(window, script.src, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      viewerPath = Net.parseViewerPath(await response.text());
    }
    return viewerPath;
  }

  // 指定したアカウントとしてXが扱うかを、読み取りだけの問い合わせで調べる。
  async function readActingUserId(userId) {
    const path = await getViewerPath();
    if (path) return Net.viewerUserId(await apiGet(path, userId));
    // 新しいUIのコードにはViewerがない。source_idを省くと、扱われたアカウント自身が返る。
    const query = new URLSearchParams({ target_id: viewingUserId() });
    return Net.actingUserId(await apiGet(`/1.1/friendships/show.json?${query}`, userId));
  }

  // ヘッダーが無視されて元のアカウントで投稿される事態を防ぐ、送信直前の確認。
  // 閲覧中のアカウント自身や未ログインのIDを指定すると403になり、ログインが外れるおそれがあるため、
  // 指定なしで取得した最新の一覧で、別アカウントとしてログイン中だと確かめてから指定する。
  async function verifyAccount(userId, screenName) {
    const accounts = Net.parseAccounts(await apiGet("/1.1/account/multi/list.json"));
    if (!accounts?.some((account) => account.userId === userId)) {
      throw new Error(`@${screenName} のログインを確認できませんでした。Xのアカウントメニューを確認してください。`);
    }
    const viewing = viewingUserId();
    if (!viewing || viewing === userId) {
      throw new Error("閲覧中のアカウントが変わっています。ページを再読み込みしてください。");
    }
    if (await readActingUserId(userId) !== userId) {
      throw new Error(`@${screenName} として操作できることを確認できませんでした。`);
    }
  }

  // ---- 別アカウントでのフォロー ----

  async function readRelationship(userId, targetId) {
    const query = new URLSearchParams({ source_id: userId, target_id: targetId });
    const json = await apiGet(`/1.1/friendships/show.json?${query}`, userId);
    return Net.parseRelationship(json, userId, targetId);
  }

  async function findTargetId(screenName) {
    if (!/^\w{1,15}$/.test(screenName ?? "")) return null;
    const query = new URLSearchParams({ target_screen_name: screenName });
    return Net.targetUserId(await apiGet(`/1.1/friendships/show.json?${query}`), screenName);
  }

  async function loadFollowAccounts({ requestId, targetId: knownId, screenName }) {
    if (!followEnabled) return;
    try {
      const targetId = knownId ?? await findTargetId(screenName);
      if (!/^\d+$/.test(targetId ?? "")) throw new Error("相手のアカウントを確認できませんでした。");
      const accounts = Net.parseAccounts(await apiGet("/1.1/account/multi/list.json"));
      const current = viewingUserId();
      if (!accounts || !current) throw new Error("アカウント一覧を確認できませんでした。");
      // 閲覧中のアカウントはX本来のボタンに任せ、相手本人も除く。
      const others = accounts.filter(({ userId }) => userId !== current && userId !== targetId);
      emit("follow-accounts", {
        requestId,
        targetId,
        accounts: await Promise.all(others.map(async (account) => ({
          ...account,
          state: await readRelationship(account.userId, targetId).catch(() => null) ?? "error"
        })))
      });
    } catch (error) {
      emit("follow-accounts", { requestId, error: error?.message || "アカウント一覧を取得できませんでした。" });
    }
  }

  // 送信は1回だけ。直後の応答には前の状態が入ることがあるため、関係を取得し直して成否を決める。
  async function changeFollow({ action, userId, screenName, targetId }) {
    const follow = action === "follow";
    const done = (state) => {
      if (follow && state === "requested") return { status: "requested" };
      return state === (follow ? "following" : "none") ? { status: "success" } : null;
    };
    try {
      await verifyAccount(userId, screenName);
      const before = await readRelationship(userId, targetId);
      if (done(before)) return done(before);
      if (before !== (follow ? "none" : "following")) throw new Error("相手との関係が変わっています。一覧を開き直してください。");
      if (!followEnabled) throw new Error("機能がオフになりました。");
      if (viewingUserId() === userId) throw new Error("閲覧中のアカウントが変わっています。ページを再読み込みしてください。");
    } catch (error) {
      return { status: "blocked", reason: error?.message || "アカウントを確認できませんでした。" };
    }

    let refused = null;
    try {
      const response = await apiSend(
        `/1.1/friendships/${follow ? "create" : "destroy"}.json`,
        userId,
        new URLSearchParams({ user_id: targetId, skip_status: "1" }).toString()
      );
      if (response.status >= 400 && response.status < 500) {
        const json = await response.json().catch(() => null);
        refused = String(json?.errors?.[0]?.message ?? `HTTP ${response.status}`);
      }
    } catch {
      // 届いたかどうか分からないので、再送せずに関係を確かめる。
    }
    for (const delay of [600, 1500, 2500]) {
      await new Promise((resolve) => { setTimeout(resolve, delay); });
      const result = done(await readRelationship(userId, targetId).catch(() => null));
      if (result) return result;
      if (refused) return { status: "failed", reason: refused };
    }
    return { status: "unknown" };
  }

  async function runFollow(detail) {
    const { requestId, action, userId, targetId } = detail;
    const valid = (action === "follow" || action === "unfollow") && [userId, targetId].every((id) => /^\d+$/.test(id));
    if (!followEnabled || followBusy || !valid || userId === targetId) {
      emit("follow-result", { requestId, status: "blocked", reason: "ほかの操作が終わってから、もう一度お試しください。" });
      return;
    }
    followBusy = true;
    try {
      emit("follow-result", { requestId, ...await changeFollow(detail) });
    } finally {
      followBusy = false;
    }
  }

  // ---- 投稿 ----

  // ---- ブックマーク ----

  const ACCOUNTS_TTL_MS = 3 * 60 * 1000;
  let loginAccounts = { time: -Infinity, list: [] };
  let bookmarkQuery = Net.BOOKMARK_QUERY;
  let bookmarkDeleteId = Net.BOOKMARK_DELETE_ID;

  async function readLogins(fresh = false) {
    if (fresh || performance.now() - loginAccounts.time > ACCOUNTS_TTL_MS) {
      const list = Net.parseAccounts(await apiGet("/1.1/account/multi/list.json"));
      if (!list) throw new Error("アカウント一覧の形式が変わっています。");
      loginAccounts = { time: performance.now(), list };
    }
    return loginAccounts.list;
  }

  // 閲覧中のアカウントならnull、ログイン中の別アカウントならそのIDを返す。それ以外は指定しない。
  async function actingAs(userId) {
    const viewing = viewingUserId();
    if (!viewing) throw new Error("Xのログイン状態を確認できませんでした。");
    if (viewing === userId) return null;
    if (!(await readLogins()).some((account) => account.userId === userId)) {
      throw new Error("このアカウントのログインを確認できませんでした。Xのアカウントメニューを確認してください。");
    }
    return userId;
  }

  // 問い合わせのIDが変わっていたら、ページが読み込み済みのコードから探す。
  async function findInScripts(parse) {
    const urls = performance.getEntriesByType("resource").map(({ name }) => name)
      .filter((name) => /^https:\/\/abs\.twimg\.com\/.+\.js$/.test(name));
    for (const url of new Set(urls)) {
      const source = await nativeFetch.call(window, url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
        .then((response) => response.text()).catch(() => "");
      const found = parse(source);
      if (found) return found;
    }
    return null;
  }

  async function readBookmarks({ userId, cursor }) {
    const read = async () => apiSend(Net.bookmarkPath(bookmarkQuery, cursor), await actingAs(userId));
    let response = await read();
    if ([400, 404, 422].includes(response.status)) {
      const found = await findInScripts(Net.parseBookmarkQuery);
      if (found && JSON.stringify(found) !== JSON.stringify(bookmarkQuery)) {
        bookmarkQuery = found;
        response = await read();
      }
    }
    if (response.status === 429) throw new Error("Xの読み込み回数の上限に達しました。15分ほど待ってから、もう一度更新してください。");
    const json = await response.json().catch(() => null);
    const page = response.ok ? Net.parseBookmarks(json) : null;
    if (!page) {
      const detail = json?.errors?.[0]?.message ?? `HTTP ${response.status}`;
      throw new Error(`ブックマークを読み取れませんでした（${detail}）。Xのブックマークページを開いてから、もう一度お試しください。`);
    }
    if (page.ownerId !== userId) throw new Error("別のアカウントのブックマークが返されたため、読み取りを止めました。");
    return page;
  }

  async function deleteBookmark({ userId, screenName, tweetId }) {
    if (!/^\d+$/.test(tweetId)) throw new Error("投稿を特定できませんでした。");
    let actor;
    try {
      actor = await actingAs(userId);
      if (actor) await verifyAccount(userId, screenName);
      if (viewingUserId() !== userId && !actor) throw new Error("閲覧中のアカウントが変わっています。もう一度お試しください。");
    } catch (error) {
      return { status: "blocked", reason: error?.message || "アカウントを確認できませんでした。" };
    }
    const send = () => apiSend(
      `/graphql/${bookmarkDeleteId}/BookmarkDelete`,
      actor,
      JSON.stringify({ queryId: bookmarkDeleteId, variables: { tweetId } }),
      "application/json"
    );
    try {
      let response = await send();
      if (response.status === 404) {
        // 404は問い合わせのIDが無効で、まだ何も行われていない。
        const found = await findInScripts(Net.parseBookmarkDeleteId);
        if (found && found !== bookmarkDeleteId) {
          bookmarkDeleteId = found;
          response = await send();
        }
      }
      const json = await response.json().catch(() => null);
      if (response.ok && json?.data?.tweet_bookmark_delete) return { status: "success" };
      const message = json?.errors?.[0]?.message;
      if (message || (response.status >= 400 && response.status < 500)) {
        return { status: "failed", reason: String(message ?? `HTTP ${response.status}`) };
      }
    } catch {
      // 届いたかどうか分からない。
    }
    return { status: "unknown" };
  }

  const bookmarkActions = {
    accounts: async () => ({ accounts: await readLogins(true) }),
    page: readBookmarks,
    delete: deleteBookmark
  };

  async function runBookmarks({ requestId, action, ...detail }) {
    try {
      if (!bookmarksEnabled || !Object.hasOwn(bookmarkActions, action)) throw new Error("ブックマークの機能がオフになっています。");
      if (action !== "accounts" && !/^\d+$/.test(detail.userId)) throw new Error("アカウントを特定できませんでした。");
      emit("bookmarks-response", { requestId, ok: true, value: await bookmarkActions[action](detail) });
    } catch (error) {
      emit("bookmarks-response", { requestId, ok: false, error: error?.message || "ブックマークを読み取れませんでした。" });
    }
  }

  // 送信していないXHRを、通信失敗としてXへ伝える。
  function failRequest(xhr) {
    Object.defineProperty(xhr, "readyState", { configurable: true, get: () => 4 });
    for (const type of ["readystatechange", "error", "loadend"]) xhr.dispatchEvent(new ProgressEvent(type));
  }

  function reportBlocked(reason, post, decision) {
    emit("result", {
      status: "blocked",
      reason,
      text: post.text,
      intentId: decision?.intentId ?? null,
      screenName: decision?.screenName ?? null
    });
  }

  function block(xhr, reason, post, decision) {
    reportBlocked(reason, post, decision);
    // Xが送信直後の状態を整えてから失敗を受け取れるよう、同期では知らせない。
    setTimeout(() => failRequest(xhr), 0);
  }

  function toResult(json, status) {
    const result = Net.parsePostResult(json);
    if (result.status === "unknown" && status >= 400 && status < 500) result.status = "failed";
    return result;
  }

  function readResult(xhr) {
    let json = null;
    try {
      json = xhr.responseType === "json" ? xhr.response : JSON.parse(xhr.responseText);
    } catch {
      // 読み取れない応答は結果不明として扱う。
    }
    return toResult(json, xhr.status);
  }

  // 通信せずに分かる、選択先では投稿できない理由。
  function refusalReason(post, headers, userId) {
    if (post.unsupported) return post.unsupported;
    if (headers.has("x-act-as-user-id")) return "権限を委任されたアカウントの使用中は選べません。";
    if (post.media.some((id) => mediaOwners.get(id) !== userId)) {
      return "画像・動画は、投稿先を選んだ後に付け直してください。";
    }
    return null;
  }

  // アップロードは閲覧中のアカウントで行い、投稿先にも使用を許可する。
  function uploadUrlFor(url, userId) {
    const target = new URL(url, location.href);
    target.searchParams.set("additional_owners", userId);
    return target.href;
  }

  function rememberMedia(json, userId) {
    // 対応付けられなかった画像は、投稿時に止める。
    if (json?.media_id_string) mediaOwners.set(String(json.media_id_string), userId);
  }

  async function sendAs(xhr, body, post, decision, request) {
    const { userId, screenName, intentId } = decision;
    const stop = (reason) => block(xhr, reason, post, decision);
    const refusal = refusalReason(post, request.headers, userId);
    if (refusal) return stop(refusal);

    // 確認を待つ間はまだ送信前なので、abort()の標準動作では中断を検知できない。
    let aborted = false;
    xhr.abort = () => { aborted = true; };
    try {
      await verifyAccount(userId, screenName);
    } catch (error) {
      return stop(error?.message || "投稿先を確認できませんでした。");
    } finally {
      delete xhr.abort;
    }
    if (aborted || !enabled) return stop("投稿が中断されました。");

    xhr.addEventListener("loadend", () => {
      emit("result", { ...readResult(xhr), intentId, userId, screenName, text: post.text });
    }, { once: true });
    nativeSetHeader.call(xhr, Net.MULTI_USER_HEADER, userId);
    return nativeSend.call(xhr, body);
  }

  XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
    const request = { method: String(method).toUpperCase(), url: String(url), headers: new Map() };
    requests.set(this, request);
    if (enabled && request.method === "POST" && Net.isMediaInit(request.url)) {
      const userId = ask("upload-target")?.userId;
      if (userId) {
        this.addEventListener("load", () => {
          try {
            rememberMedia(JSON.parse(this.responseText), userId);
          } catch {
            // 読み取れない応答は対応付けない。
          }
        }, { once: true });
        return nativeOpen.call(this, method, uploadUrlFor(request.url, userId), ...rest);
      }
    }
    return nativeOpen.call(this, method, url, ...rest);
  };

  function learnAuthorization(headers) {
    const bearer = headers.get("authorization");
    if (authorization || !needsAuthorization() || !bearer?.startsWith("Bearer ") || !headers.has("x-csrf-token")) return;
    authorization = bearer;
    authWaiters.forEach((resolve) => resolve());
    authWaiters = [];
  }

  XMLHttpRequest.prototype.setRequestHeader = function setRequestHeader(name, value) {
    const headers = requests.get(this)?.headers;
    if (headers && needsAuthorization()) {
      headers.set(String(name).toLowerCase(), String(value));
      learnAuthorization(headers);
    }
    return nativeSetHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function send(body) {
    const request = requests.get(this);
    const post = enabled && request?.method === "POST" ? Net.inspectPost(request.url, body) : null;
    if (post) {
      const decision = ask("decide", { text: post.text });
      if (decision?.action === "block") return block(this, decision.reason, post, decision);
      if (decision?.action === "send") {
        void sendAs(this, body, post, decision, request);
        return undefined;
      }
    }
    return nativeSend.apply(this, arguments);
  };

  // 以前からのUIは投稿にXHR、新しいUIはfetchを使う。
  async function fetchAs(input, init, post, decision) {
    const { userId, screenName, intentId } = decision;
    const stop = (reason) => {
      reportBlocked(reason, post, decision);
      throw new TypeError("Failed to fetch");
    };
    const headers = new Headers(init.headers);
    const refusal = refusalReason(post, headers, userId);
    if (refusal) return stop(refusal);
    let problem = null;
    try {
      await verifyAccount(userId, screenName);
    } catch (error) {
      problem = error?.message || "投稿先を確認できませんでした。";
    }
    if (problem) return stop(problem);
    if (init.signal?.aborted || !enabled) return stop("投稿が中断されました。");

    const report = (result) => emit("result", { ...result, intentId, userId, screenName, text: post.text });
    headers.set(Net.MULTI_USER_HEADER, userId);
    let response;
    try {
      response = await nativeFetch.call(window, input, { ...init, headers });
    } catch (error) {
      report({ status: "unknown" });
      throw error;
    }
    void response.clone().json().catch(() => null).then((json) => report(toResult(json, response.status)));
    return response;
  }

  const isXApi = (url) => /^https:\/\/(?:api\.)?x\.com\//.test(new URL(url, location.href).href);

  window.fetch = function fetch(input, init) {
    const isRequest = input instanceof Request;
    const url = isRequest ? input.url : String(input);
    try {
      if (!authorization && needsAuthorization() && isXApi(url)) {
        learnAuthorization(new Headers(init?.headers ?? (isRequest ? input.headers : undefined)));
      }
    } catch {
      // 不正な指定は、本来のfetchに判断させる。
    }
    if (enabled) {
      const post = Net.inspectPost(url, init?.body);
      if (post) {
        const decision = ask("decide", { text: post.text });
        if (decision?.action === "send") return fetchAs(input, init, post, decision);
        if (decision && decision.action !== "pass") {
          reportBlocked(decision.reason, post, decision);
          return Promise.reject(new TypeError("Failed to fetch"));
        }
      } else if (!isRequest && Net.isMediaInit(url)) {
        const userId = ask("upload-target")?.userId;
        if (userId) {
          return nativeFetch.call(window, uploadUrlFor(url, userId), init).then((response) => {
            // 投稿より先に対応付けが終わるよう、読み取りを待ってから返す。
            return response.clone().json().catch(() => null).then((json) => {
              rememberMedia(json, userId);
              return response;
            });
          });
        }
      }
    }
    return nativeFetch.apply(this, arguments);
  };

  // 新しいUIはサーバーで作った画面をReactが引き継ぐ。その前に部品を足すと表示が作り直されるため、完了を調べる。
  on("hydration-check", () => {
    const nodes = [...document.querySelectorAll("main textarea, main button[data-slot]")];
    const taken = nodes.length > 0 && nodes.every((node) => Object.keys(node).some((key) => key.startsWith("__react")));
    emit("hydration", { ready: taken || performance.now() > 10000 });
  });
  on("enable", (detail) => {
    enabled = detail.enabled === true;
    if (!enabled) {
      mediaOwners.clear();
      releaseAuthorization();
    }
  });
  on("load-accounts", () => { void loadAccounts(); });
  on("follow-enable", (detail) => {
    followEnabled = detail.enabled === true;
    releaseAuthorization();
  });
  on("follow-load", (detail) => { void loadFollowAccounts(detail); });
  on("bookmarks-enable", (detail) => {
    bookmarksEnabled = detail.enabled === true;
    releaseAuthorization();
  });
  on("bookmarks-request", (detail) => { void runBookmarks(detail); });
  on("follow-run", (detail) => { void runFollow(detail); });
})();
