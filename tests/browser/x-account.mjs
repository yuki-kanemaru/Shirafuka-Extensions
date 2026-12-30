// 拡張機能をロードしたChromiumと模擬のx.comで、投稿アカウントの選択を確認する。
// 実際のXへは一切通信しない。実行: node tests/browser/x-account.mjs
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function loadPlaywright() {
  const bases = [
    process.env.PLAYWRIGHT_MODULE_PATH,
    path.join(root, "package.json"),
    path.join(homedir(), "Documents", "Program", "codex-web-debug-tools", "package.json")
  ].filter(Boolean);
  for (const base of bases) {
    try {
      return createRequire(base)("playwright");
    } catch {
      // 次の候補へ
    }
  }
  throw new Error("playwright が見つかりません。PLAYWRIGHT_MODULE_PATH を指定してください。");
}

function findChromiumExecutable() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH;
  const base = path.join(process.env.LOCALAPPDATA ?? "", "ms-playwright");
  if (!existsSync(base)) return undefined;
  return readdirSync(base)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
    .map((name) => path.join(base, name, "chrome-win64", "chrome.exe"))
    .find((exe) => existsSync(exe));
}

// 2026-12-30に実際のXで確認した構造（Draft.jsの編集欄・data-testid・XHR）のうち、頼る部分だけを再現する。
// 自分のアイコンは入力欄と投稿ボタンを含む範囲の外にあり、引用カードは入力欄のすぐ下にある。
const icon = (name) => `<div data-testid="UserAvatar-Container-${name}" style="position:relative;width:40px;height:40px;background:#9ab;border-radius:50%"></div>`;
const composer = (button, card = "") => `${icon("main_acc")}<div><div><div data-testid="tweetTextarea_0_label"><div data-testid="tweetTextarea_0" role="textbox" contenteditable="true"><div data-block="true"><br></div></div></div>${card}</div><button data-testid="${button}">ポスト</button></div>`;
const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>X</title>
<style>body{font-family:sans-serif;background:#fff}#home,#reply{width:560px;margin:24px;padding:12px;border:1px solid #ccc}[role=textbox]{min-height:28px}</style>
<script src="https://abs.twimg.com/responsive-web/client-web/main.test.js"></script></head>
<body><div id="home">${composer("tweetButtonInline")}</div><div id="reply" role="dialog">${icon("reply_to")}${composer("tweetButton", icon("quoted"))}</div>
<script>
window.errors = [];
const xhr = (method, url, body) => new Promise((resolve, reject) => {
  const x = new XMLHttpRequest();
  x.open(method, url);
  x.withCredentials = true;
  x.setRequestHeader("authorization", "Bearer test");
  x.setRequestHeader("x-csrf-token", "csrf");
  x.onreadystatechange = () => { if (x.readyState === 4) x.status === 0 ? reject(new Error("network")) : resolve(x.responseText); };
  x.send(body);
});
window.post = (text, extra = {}) => xhr("POST", "/i/api/graphql/q/CreateTweet", JSON.stringify({ variables: { tweet_text: text, ...extra } }));
window.upload = () => xhr("POST", "https://upload.x.com/i/media/upload.json?command=INIT&total_bytes=1");
for (const scope of [document.querySelector("#home"), document.querySelector("#reply")]) {
  const box = scope.querySelector("[role=textbox]");
  const draw = (value, caret) => {
    const block = box.firstElementChild;
    block.replaceChildren(value ? document.createTextNode(value) : document.createElement("br"));
    getSelection().collapse(value ? block.firstChild : block, caret);
  };
  const offset = () => getSelection().anchorNode.nodeType === 3 ? getSelection().anchorOffset : 0;
  // Draft.jsと同じく、入力を自前で処理してから画面へ反映する。
  let pending = null;
  box.addEventListener("keydown", (event) => {
    if (event.key !== "Backspace") return;
    event.preventDefault();
    const now = pending ?? { value: box.firstElementChild.textContent, caret: offset() };
    if (now.caret === 0) return;
    pending = { value: now.value.slice(0, now.caret - 1) + now.value.slice(now.caret), caret: now.caret - 1 };
    setTimeout(() => { if (pending) draw(pending.value, pending.caret); pending = null; }, 0);
  });
  box.addEventListener("beforeinput", (event) => {
    if (event.inputType !== "insertText") return;
    event.preventDefault();
    const value = box.firstElementChild.textContent; const at = offset();
    draw(value.slice(0, at) + event.data + value.slice(at), at + event.data.length);
  });
  scope.querySelector("button").addEventListener("click", () => {
    post(box.firstElementChild.textContent, window.extra).then(() => draw("", 0), (error) => errors.push(String(error)));
  });
}
xhr("GET", "/i/api/graphql/q/HomeTimeline");
</script></body></html>`;

const { chromium } = loadPlaywright();
const userDataDir = await mkdtemp(path.join(tmpdir(), "shirafuka-x-"));
let context;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: findChromiumExecutable(),
    headless: true,
    viewport: { width: 900, height: 700 },
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--no-first-run", "--no-default-browser-check"]
  });
  await context.addCookies([
    { name: "twid", value: "u%3D1", domain: "x.com", path: "/", secure: true },
    { name: "ct0", value: "csrf", domain: "x.com", path: "/", secure: true }
  ]);

  const posts = [];
  const uploads = [];
  let headerIgnored = false;
  let loggedIn = true;
  const selfHeaders = [];
  await context.route("https://abs.twimg.com/**", (route) => route.fulfill({
    contentType: "text/javascript",
    headers: { "access-control-allow-origin": "*" },
    body: 'window.q={queryId:"v",operationName:"Viewer",operationType:"query",metadata:{featureSwitches:["f"],fieldToggles:["t"]}};'
  }));
  await context.route(/^https:\/\/([\w-]+\.)?x\.com\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const user = request.headers()["x-web-auth-multi-user-id"] ?? null;
    const cors = { "access-control-allow-origin": "https://x.com", "access-control-allow-credentials": "true", "access-control-allow-headers": "authorization,x-csrf-token" };
    const json = (value) => route.fulfill({ json: value, headers: cors });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 200, headers: cors });
    if (user && user !== "2") selfHeaders.push(user);
    if (url.pathname.endsWith("/multi/list.json")) {
      if (!loggedIn) return json({ users: [{ user_id: "1", screen_name: "main_acc", name: "メイン" }] });
      return json({ users: [
        { user_id: "1", screen_name: "main_acc", name: "メイン" },
        { user_id: "2", screen_name: "sub_acc", name: "サブ" },
        { user_id: "3", screen_name: "work_acc", name: "仕事" }
      ] });
    }
    if (url.pathname.endsWith("/Viewer")) {
      return json({ data: { viewer: { user_results: { result: { rest_id: headerIgnored ? "1" : user } } } } });
    }
    if (url.pathname.endsWith("/CreateTweet")) {
      posts.push({ user, text: request.postDataJSON().variables.tweet_text });
      return json({ data: { create_tweet: { tweet_results: { result: { rest_id: String(posts.length) } } } } });
    }
    if (url.hostname === "upload.x.com") {
      uploads.push({ user, owners: url.searchParams.get("additional_owners") });
      return json({ media_id_string: "77" });
    }
    if (url.pathname.startsWith("/i/api/")) return json({});
    return route.fulfill({ contentType: "text/html", body: html });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.goto("https://x.com/home");
  const home = page.locator("#home");
  const box = home.locator("[role=textbox]");
  const value = async () => (await box.textContent()).trim();
  // 編集欄は入力を後から画面へ反映するため、空になるまで待つ。
  const untilEmpty = () => page.waitForFunction(() => document.querySelector("#home [role=textbox]").textContent.trim() === "", null, { timeout: 5000 });
  const clear = async () => { await box.click(); await page.keyboard.press("End"); for (let n = (await value()).length; n > 0; n -= 1) await page.keyboard.press("Backspace"); await untilEmpty(); };
  const label = home.locator(".sx-label");
  const notice = page.locator(".sx-notice p");
  const top = await box.evaluate((node) => node.getBoundingClientRect().top);
  await label.waitFor();
  assert.equal(await box.evaluate((node) => node.getBoundingClientRect().top), top);
  assert.equal(await home.locator("[data-testid=UserAvatar-Container-main_acc] > .sx-bar").count(), 1);
  const step = (name) => console.log(`✔ ${name}`);
  const submit = () => home.locator("[data-testid=tweetButtonInline]").click();
  const pick = async (text) => {
    await clear();
    await box.pressSequentially("/sub");
    await home.locator(".sx-option").first().waitFor();
    await box.press("Enter");
    await label.filter({ hasText: "@sub_acc" }).waitFor();
    await untilEmpty();
    if (text) await box.pressSequentially(text);
  };

  await box.pressSequentially("普通の投稿");
  await submit();
  await assert.doesNotReject(page.waitForFunction(() => document.querySelector("#home [role=textbox]").textContent === ""));
  assert.deepEqual(posts.at(-1), { user: null, text: "普通の投稿" });
  step("未選択の投稿は元のアカウントのまま送る");

  await box.pressSequentially("/");
  await home.locator(".sx-option").nth(2).waitFor();
  await mkdir(path.join(root, "output", "playwright"), { recursive: true });
  await page.screenshot({ path: path.join(root, "output", "playwright", "x-account-menu.png") });
  await box.press("Escape");
  assert.equal(await home.locator(".sx-menu").isVisible(), false);
  assert.equal(await value(), "/");
  step("一覧を開き、Escで閉じる");

  await pick("サブの投稿");
  assert.equal(await page.locator("#reply .sx-label").textContent(), "投稿先を選ぶ");
  await page.screenshot({ path: path.join(root, "output", "playwright", "x-account-selected.png") });
  await submit();
  await notice.filter({ hasText: "@sub_acc で投稿しました" }).waitFor();
  assert.deepEqual(posts.at(-1), { user: "2", text: "サブの投稿" });
  await page.screenshot({ path: path.join(root, "output", "playwright", "x-account-toast.png") });
  assert.equal(await label.textContent(), "投稿先を選ぶ");
  step("選んだアカウントで投稿し、選択を解除する");

  await clear();
  await box.pressSequentially("本文");
  await home.locator(".sx-open").click();
  await home.locator(".sx-option", { hasText: "@sub_acc" }).click();
  await label.filter({ hasText: "@sub_acc" }).waitFor();
  assert.equal(await value(), "本文");
  await home.locator(".sx-clear").click();
  assert.equal(await label.textContent(), "投稿先を選ぶ");
  step("アイコンからも選べ、×で解除できる");

  const count = posts.length;
  await pick("止まる投稿");
  headerIgnored = true;
  await submit();
  await notice.filter({ hasText: "確認できませんでした" }).waitFor();
  assert.equal(posts.length, count);
  assert.equal(await value(), "止まる投稿");
  await page.screenshot({ path: path.join(root, "output", "playwright", "x-account-toast-error.png") });
  headerIgnored = false;
  step("選択先を確認できなければ送信せず、本文を残す");

  loggedIn = false;
  await submit();
  await notice.filter({ hasText: "ログインを確認できませんでした" }).waitFor();
  assert.equal(posts.length, count);
  loggedIn = true;
  step("選択先がログアウト済みなら、IDを指定せずに止める");

  await page.evaluate(() => post("別の内容").catch(() => {}));
  await notice.filter({ hasText: "照合できませんでした" }).waitFor();
  assert.equal(posts.length, count);
  step("選択中に照合できない投稿は止める");

  await box.focus();
  await page.evaluate(() => { window.extra = { media: { media_entities: [{ media_id: "77" }] } }; });
  await submit();
  await notice.filter({ hasText: "付け直してください" }).waitFor();
  assert.equal(posts.length, count);
  await page.evaluate(() => upload());
  assert.deepEqual(uploads, [{ user: null, owners: "2" }]);
  await submit();
  await notice.filter({ hasText: "@sub_acc で投稿しました" }).waitFor();
  assert.equal(posts.at(-1).user, "2");
  step("画像は選択先に使用を許可したものだけ送る");

  const reply = page.locator("#reply");
  assert.equal(await page.locator("[data-testid=UserAvatar-Container-main_acc] > .sx-bar").count(), 2);
  assert.equal(await page.locator("[data-testid=UserAvatar-Container-quoted] .sx-bar, [data-testid=UserAvatar-Container-reply_to] .sx-bar").count(), 0);
  step("返信先や引用元ではなく、自分のアイコンに付ける");

  // 投稿ポップアップを開閉すると、URLだけが /compose/post に変わって戻る。
  await clear();
  for (const target of ["/compose/post", "/home"]) {
    await page.evaluate((to) => { history.pushState({}, "", to); document.body.append(document.createElement("i")); }, target);
    await page.waitForTimeout(400);
  }
  assert.equal(await home.locator(".sx-bar").count(), 1);
  await page.evaluate(() => { window.extra = {}; });
  await home.locator(".sx-open").click();
  await home.locator(".sx-option", { hasText: "@sub_acc" }).click();
  await box.pressSequentially("開閉後の投稿");
  const beforeReopen = posts.length;
  await submit();
  await page.waitForFunction(() => document.querySelector("#home [role=textbox]").textContent === "");
  assert.equal(posts.length, beforeReopen + 1);
  assert.deepEqual(posts.at(-1), { user: "2", text: "開閉後の投稿" });
  step("投稿ポップアップを開閉した後も、選んだアカウントで投稿する");
  await reply.locator("[role=textbox]").click();
  await page.keyboard.type("/sub");
  await reply.locator(".sx-option").first().waitFor();
  await page.keyboard.press("Enter");
  await reply.locator(".sx-label", { hasText: "@sub_acc" }).waitFor();
  assert.equal(await label.textContent(), "投稿先を選ぶ");
  step("ダイアログの投稿欄は、ホームの投稿欄とは別に選べる");

  assert.deepEqual(selfHeaders, []);
  assert.deepEqual(pageErrors, []);
  console.log("PASS");
} finally {
  await context?.close().catch(() => {});
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
