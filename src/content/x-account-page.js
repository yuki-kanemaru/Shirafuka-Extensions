// Xのページ側（MAIN world）で動き、選択されたアカウントとして投稿・フォローを送る。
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

  // どちらかの機能が使う間（設定を受け取る前も含む）だけ、認証ヘッダーを持つ。
  const needsAuthorization = () => enabled !== false || followEnabled !== false;
  function releaseAuthorization() {
    if (!needsAuthorization()) authorization = null;
  }

  const viewingUserId = () => /(?:^|;\s*)twid=(?:"?)u%3D(\d+)/.exec(document.cookie)?.[1] ?? null;

  // bodyを渡したときだけPOSTする。応答の成否は呼び出し側で判断する。
  async function apiSend(path, userId = null, body = undefined) {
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
    if (body) headers["content-type"] = "application/x-www-form-urlencoded";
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
    if (!viewerPath) throw new Error("投稿先を確認する方法が変わったため、投稿できません。");
    return viewerPath;
  }

  // ヘッダーが無視されて元のアカウントで投稿される事態を防ぐ、送信直前の確認。
  // 閲覧中のアカウント自身や未ログインのIDを指定すると403になり、ログインが外れるおそれがあるため、
  // 指定なしで取得した最新の一覧で、別アカウントとしてログイン中だと確かめてから指定する。
  async function verifyAccount(userId, screenName) {
    const accounts = Net.parseAccounts(await apiGet("/1.1/account/multi/list.json"));
    if (!accounts?.some((account) => account.userId === userId)) {
      throw new Error(`@${screenName} のログインを確認できませんでした。Xのアカウントメニューを確認してください。`);
    }
    if (!/(?:^|;\s*)twid=/.test(document.cookie) || document.cookie.includes(`twid=u%3D${userId}`)) {
      throw new Error("閲覧中のアカウントが変わっています。ページを再読み込みしてください。");
    }
    if (Net.viewerUserId(await apiGet(await getViewerPath(), userId)) !== userId) {
      throw new Error(`@${screenName} として投稿できることを確認できませんでした。`);
    }
  }

  // ---- 別アカウントでのフォロー ----

  async function readRelationship(userId, targetId) {
    const query = new URLSearchParams({ source_id: userId, target_id: targetId });
    const json = await apiGet(`/1.1/friendships/show.json?${query}`, userId);
    return Net.parseRelationship(json, userId, targetId);
  }

  async function loadFollowAccounts({ requestId, targetId }) {
    if (!followEnabled || !/^\d+$/.test(targetId)) return;
    try {
      const accounts = Net.parseAccounts(await apiGet("/1.1/account/multi/list.json"));
      const current = viewingUserId();
      if (!accounts || !current) throw new Error("アカウント一覧を確認できませんでした。");
      // 閲覧中のアカウントはX本来のボタンに任せ、相手本人も除く。
      const others = accounts.filter(({ userId }) => userId !== current && userId !== targetId);
      emit("follow-accounts", {
        requestId,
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

  // 送信していないXHRを、通信失敗としてXへ伝える。
  function failRequest(xhr) {
    Object.defineProperty(xhr, "readyState", { configurable: true, get: () => 4 });
    for (const type of ["readystatechange", "error", "loadend"]) xhr.dispatchEvent(new ProgressEvent(type));
  }

  function block(xhr, reason, post, decision) {
    emit("result", {
      status: "blocked",
      reason,
      text: post.text,
      intentId: decision?.intentId ?? null,
      screenName: decision?.screenName ?? null
    });
    // Xが送信直後の状態を整えてから失敗を受け取れるよう、同期では知らせない。
    setTimeout(() => failRequest(xhr), 0);
  }

  function readResult(xhr) {
    if (xhr.status === 0) return { status: "unknown" };
    let json = null;
    try {
      json = xhr.responseType === "json" ? xhr.response : JSON.parse(xhr.responseText);
    } catch {
      // 読み取れない応答は結果不明として扱う。
    }
    const result = Net.parsePostResult(json);
    if (result.status === "unknown" && xhr.status >= 400 && xhr.status < 500) result.status = "failed";
    return result;
  }

  async function sendAs(xhr, body, post, decision, request) {
    const { userId, screenName, intentId } = decision;
    const stop = (reason) => block(xhr, reason, post, decision);
    if (post.unsupported) return stop(post.unsupported);
    if (request.headers.has("x-act-as-user-id")) return stop("権限を委任されたアカウントの使用中は選べません。");
    if (post.media.some((id) => mediaOwners.get(id) !== userId)) {
      return stop("画像・動画は、投稿先を選んだ後に付け直してください。");
    }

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
        // アップロードは閲覧中のアカウントで行い、投稿先にも使用を許可する。
        const target = new URL(request.url, location.href);
        target.searchParams.set("additional_owners", userId);
        this.addEventListener("load", () => {
          try {
            const id = JSON.parse(this.responseText).media_id_string;
            if (id) mediaOwners.set(String(id), userId);
          } catch {
            // 対応付けられなかった画像は、投稿時に止める。
          }
        }, { once: true });
        return nativeOpen.call(this, method, target.href, ...rest);
      }
    }
    return nativeOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function setRequestHeader(name, value) {
    const headers = requests.get(this)?.headers;
    if (headers && needsAuthorization()) {
      headers.set(String(name).toLowerCase(), String(value));
      const bearer = headers.get("authorization");
      if (!authorization && bearer?.startsWith("Bearer ") && headers.has("x-csrf-token")) {
        authorization = bearer;
        authWaiters.forEach((resolve) => resolve());
        authWaiters = [];
      }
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

  // 現在のXは投稿にXHRを使う。fetchへ変わった場合は、選択中の投稿だけを止める。
  window.fetch = function fetch(input, init) {
    if (enabled) {
      const post = Net.inspectPost(input instanceof Request ? input.url : input, init?.body);
      if (post) {
        const decision = ask("decide", { text: post.text });
        if (decision && decision.action !== "pass") {
          emit("result", {
            status: "blocked",
            reason: decision.reason ?? "Xの投稿方法が変わったため、投稿できません。",
            text: post.text,
            intentId: decision.intentId ?? null
          });
          return Promise.reject(new TypeError("Failed to fetch"));
        }
      }
    }
    return nativeFetch.apply(this, arguments);
  };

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
  on("follow-run", (detail) => { void runFollow(detail); });
})();
