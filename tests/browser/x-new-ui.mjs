// 新しいUI（x-web）を模したx.comで、投稿アカウントの選択と別アカウントでのフォローを確認する。
// 実際のXへは一切通信しない。実行: node tests/browser/x-new-ui.mjs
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

// 2026-12-30に実際のXで確認した構造（data-composer・textarea・api.x.comへのfetch）のうち、頼る部分だけを再現する。
const face = (name) => `<div style="overflow:hidden;width:40px;height:40px;border-radius:50%;background:#9ab"><img alt="@${name}" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg'/%3E" style="display:block;width:40px;height:40px"></div>`;
const field = (text) => `<div style="flex:1"><textarea aria-label="${text}" aria-autocomplete="list" rows="1" style="width:100%;font-size:18px;line-height:24px"></textarea></div>`;
const button = (text, attributes = "") => `<button data-slot="xds-button" type="button" ${attributes}>${text}</button>`;
const homePage = `<form id="home"><div data-composer="v1"><div style="display:flex;gap:12px"><a href="/main_acc">${face("main_acc")}</a>${field("いまどうしてる?")}</div>${button("画", 'aria-label="メディアを追加"')}${button("ポスト")}</div></form>
<div id="reply" role="dialog" data-composer="v1">${button("下書き")}<form><div style="display:flex"><div data-post-avatar="true">${face("main_acc")}</div><p>自分の投稿への返信</p></div><div style="display:flex;gap:12px">${face("main_acc")}${field("返信をポスト")}</div>${face("quoted")}</form>
<form><div style="display:flex;gap:12px">${face("main_acc")}${field("続き")}</div>${button("すべてポスト")}</form></div>`;
const follow = (name, id = "") => `<div style="flex:1"><span>${button("フォロー", `${id} aria-label="@${name}さんをフォロー"`)}</span></div>`;
const profilePage = `<div style="display:flex;gap:8px;padding:120px 16px 0"><div style="flex:1">${button("メッセージ")}</div>${follow("Target_A", 'id="native"')}</div><div role="link">${follow("target_a")}</div><div style="height:2000px"></div>`;
const html = (body) => `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>X</title>
<style>body{font-family:sans-serif;background:#fff;margin:0}form,#reply{width:560px;margin:16px;padding:12px;border:1px solid #ccc}</style></head>
<body><main>${body}</main>
<script>
window.errors = [];
const headers = () => new Headers({ authorization: "Bearer test", "x-csrf-token": "csrf", "content-type": "application/json" });
window.post = (text, media = null) => fetch("https://api.x.com/graphql/q/CreateTweet", { method: "POST", headers: headers(), credentials: "include", body: JSON.stringify({ variables: { tweet_text: text, media } }) })
  .then((response) => response.json());
window.upload = () => fetch(new URL("https://upload.x.com/i/media/upload.json?command=INIT&total_bytes=1"), { method: "POST", headers: headers(), credentials: "include" }).then((response) => response.json());
for (const scope of document.querySelectorAll("#home, #reply")) {
  const fields = [...scope.querySelectorAll("textarea")];
  [...scope.querySelectorAll("button")].at(-1).addEventListener("click", async () => {
    try {
      for (const node of fields) await post(node.value, window.media);
      fields.forEach((node) => { node.value = ""; });
    } catch (error) { errors.push(String(error)); }
  });
}
document.querySelector("a")?.addEventListener("click", () => { window.left = true; });
window.early = false;
setTimeout(() => {
  window.early = Boolean(document.querySelector(".shirafuka-x-account"));
  document.querySelectorAll("main textarea, main button[data-slot]").forEach((node) => { node.__reactFiber$test = {}; });
}, 900);
fetch("https://api.x.com/graphql/q/HomeTimeline", { headers: headers(), credentials: "include" });
</script></body></html>`;

const { chromium } = loadPlaywright();
const userDataDir = await mkdtemp(path.join(tmpdir(), "shirafuka-x-new-"));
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
  const writes = [];
  const wrongHeaders = [];
  const relations = new Map();
  let headerIgnored = false;
  let mode = "ok"; // ok / refuse（403） / lost（届いたか不明）
  await context.route(/^https:\/\/([\w-]+\.)?x\.com\//, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const user = request.headers()["x-web-auth-multi-user-id"] ?? null;
    const cors = {
      "access-control-allow-origin": "https://x.com",
      "access-control-allow-credentials": "true",
      "access-control-allow-headers": "authorization,x-csrf-token,content-type,x-web-auth-multi-user-id"
    };
    const json = (value, status = 200) => route.fulfill({ status, json: value, headers: cors });
    if (request.method() === "OPTIONS") return route.fulfill({ status: 200, headers: cors });
    if (user && user !== "2" && user !== "3") wrongHeaders.push(user);
    if (url.pathname.endsWith("/multi/list.json")) {
      return json({ users: [
        { user_id: "1", screen_name: "main_acc", name: "メイン" },
        { user_id: "2", screen_name: "sub_acc", name: "サブ" },
        { user_id: "3", screen_name: "work_acc", name: "仕事" }
      ] });
    }
    if (url.pathname.endsWith("/friendships/show.json")) {
      const source = url.searchParams.get("source_id") ?? (headerIgnored ? "1" : user ?? "1");
      const name = url.searchParams.get("target_screen_name");
      const target = name ? "90" : url.searchParams.get("target_id");
      return json({ relationship: {
        source: { id_str: source, following: relations.get(`${source}:${target}`) === true, following_requested: false },
        target: { id_str: target, screen_name: name ?? "x" }
      } });
    }
    const action = /\/friendships\/(create|destroy)\.json$/.exec(url.pathname)?.[1];
    if (action) {
      const target = new URLSearchParams(request.postData()).get("user_id");
      writes.push({ action, user, target });
      relations.set(`${user}:${target}`, action === "create");
      return json({ id_str: target });
    }
    if (url.pathname.endsWith("/CreateTweet")) {
      posts.push({ user, text: request.postDataJSON().variables.tweet_text });
      if (mode === "refuse") return json({ errors: [{ message: "制限されています" }] }, 403);
      if (mode === "lost") return route.abort();
      // 新しいUIと同じく、IDはresultの外側に入る。
      return json({ data: { create_tweet: { tweet_results: { rest_id: String(posts.length), result: { __typename: "Tweet", core: { user_results: { rest_id: user ?? "1" } } } } } } });
    }
    if (url.hostname === "upload.x.com") {
      uploads.push({ user, owners: url.searchParams.get("additional_owners") });
      return json({ media_id_string: "77" });
    }
    if (url.hostname === "api.x.com" || url.pathname.startsWith("/i/api/")) return json({});
    return route.fulfill({ contentType: "text/html", body: html(url.pathname === "/home" ? homePage : profilePage) });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  const step = (name) => console.log(`✔ ${name}`);
  const notice = page.locator(".sx-notice p");
  const shot = async (name) => {
    await mkdir(path.join(root, "output", "playwright"), { recursive: true });
    await page.screenshot({ path: path.join(root, "output", "playwright", name) });
  };

  await page.goto("https://x.com/home");
  const home = page.locator("#home");
  const box = home.locator("textarea");
  const label = home.locator(".sx-label");
  await label.waitFor();
  assert.equal(await page.evaluate(() => window.early), false);
  assert.equal(await page.locator(".sx-bar").count(), 2);
  for (const scope of [home, page.locator("#reply")]) {
    const bar = await scope.locator(".sx-bar").boundingBox();
    const image = await scope.locator(".sx-bar + * img, .sx-bar + a img").first().boundingBox();
    assert.deepEqual([bar.x, bar.y, bar.width, bar.height], [image.x, image.y, image.width, image.height]);
  }
  assert.equal(await page.locator("[data-post-avatar] .sx-bar").count(), 0);
  step("画面の引き継ぎを待ち、自分のアイコンにぴったり重ねる");

  const submit = () => home.getByRole("button", { name: "ポスト", exact: true }).click();
  const pick = async (text) => {
    await box.fill("");
    await box.pressSequentially("/sub");
    await home.locator(".sx-option").first().waitFor();
    await box.press("Enter");
    await label.filter({ hasText: "@sub_acc" }).waitFor();
    assert.equal(await box.inputValue(), "");
    await box.pressSequentially(text);
  };
  const untilEmpty = () => page.waitForFunction(() => document.querySelector("#home textarea").value === "");

  await box.pressSequentially("普通の投稿");
  await submit();
  await untilEmpty();
  assert.deepEqual(posts, [{ user: null, text: "普通の投稿" }]);
  step("未選択の投稿は元のアカウントのまま送る");

  await box.pressSequentially("/");
  await home.locator(".sx-option").nth(2).waitFor();
  await shot("x-new-ui-menu.png");
  const menuBox = await home.locator(".sx-menu").boundingBox();
  assert.ok(menuBox.y >= (await box.boundingBox()).y + 24);
  await box.press("Escape");
  assert.equal(await home.locator(".sx-menu").isVisible(), false);
  await pick("サブの投稿");
  await shot("x-new-ui-selected.png");
  await submit();
  await notice.filter({ hasText: "@sub_acc で投稿しました" }).waitFor();
  assert.deepEqual(posts.at(-1), { user: "2", text: "サブの投稿" });
  assert.equal(await label.textContent(), "投稿先を選ぶ");
  step("「/」で選んだアカウントで投稿し、選択を解除する");

  await untilEmpty();
  await box.fill("本文");
  await home.locator(".sx-open").click();
  await home.locator(".sx-option", { hasText: "@sub_acc" }).click();
  await label.filter({ hasText: "@sub_acc" }).waitFor();
  assert.equal(await box.inputValue(), "本文");
  assert.equal(await page.evaluate(() => window.left ?? false), false);
  let count = posts.length;
  headerIgnored = true;
  await submit();
  await notice.filter({ hasText: "確認できませんでした" }).waitFor();
  assert.equal(posts.length, count);
  assert.equal(await box.inputValue(), "本文");
  headerIgnored = false;
  step("アイコンからも選べ、選択先を確認できなければ送信しない");

  await page.evaluate(() => post("別の内容").catch(() => {}));
  await notice.filter({ hasText: "照合できませんでした" }).waitFor();
  assert.equal(posts.length, count);
  step("選択中に照合できない投稿は止める");

  await box.focus();
  await page.evaluate(() => { window.media = { media_entities: [{ media_id: "77" }] }; });
  await submit();
  await notice.filter({ hasText: "付け直してください" }).waitFor();
  assert.equal(posts.length, count);
  await page.evaluate(() => upload());
  assert.deepEqual(uploads, [{ user: null, owners: "2" }]);
  await submit();
  await notice.filter({ hasText: "@sub_acc で投稿しました" }).waitFor();
  assert.equal(posts.at(-1).user, "2");
  await page.evaluate(() => { window.media = null; });
  await untilEmpty();
  step("画像は選択先に使用を許可したものだけ送る");

  mode = "refuse";
  await pick("断られる投稿");
  await submit();
  await notice.filter({ hasText: "失敗しました。制限されています" }).waitFor();
  mode = "lost";
  await pick("行方不明の投稿");
  await submit();
  await notice.filter({ hasText: "投稿結果を確認できません" }).waitFor();
  count = posts.length;
  await page.evaluate(() => post("行方不明の投稿").catch(() => {}));
  await notice.filter({ hasText: "再送を止めました" }).waitFor();
  assert.equal(posts.length, count);
  mode = "ok";
  await home.locator(".sx-bar").hover();
  await home.locator(".sx-clear").click();
  step("失敗と結果不明を区別し、Xによる自動の再送も止める");

  const reply = page.locator("#reply");
  await reply.locator("textarea").first().click();
  await page.keyboard.type("/work");
  await reply.locator(".sx-option").first().waitFor();
  await page.keyboard.press("Enter");
  await reply.locator(".sx-label", { hasText: "@work_acc" }).waitFor();
  assert.equal(await label.textContent(), "投稿先を選ぶ");
  await page.keyboard.type("1つ目");
  await reply.locator("textarea").nth(1).fill("2つ目");
  await reply.getByRole("button", { name: "すべてポスト" }).click();
  await reply.locator(".sx-label", { hasText: "投稿先を選ぶ" }).waitFor();
  assert.deepEqual(posts.slice(-2), [{ user: "3", text: "1つ目" }, { user: "3", text: "2つ目" }]);
  step("ダイアログの連続ポストは、すべて選んだアカウントで送る");

  await page.goto("https://x.com/target_a");
  const opener = page.locator(".sx-follow-open");
  const menu = page.locator(".sx-follow .sx-menu");
  const option = menu.locator(".sx-option", { hasText: "@sub_acc" });
  await opener.waitFor();
  assert.equal(await page.evaluate(() => window.early), false);
  assert.equal(await opener.count(), 1);
  assert.equal(await page.locator("[role=link] .sx-follow").count(), 0);
  await opener.click();
  await option.waitFor();
  assert.deepEqual(await menu.locator(".sx-sub").allTextContents(), ["@sub_acc", "@work_acc"]);
  await shot("x-new-ui-follow.png");
  await option.click();
  await notice.filter({ hasText: "@sub_acc で @Target_A をフォローしました" }).waitFor();
  await opener.click();
  await option.click();
  assert.equal(writes.length, 1);
  await menu.locator(".sx-danger").click();
  await notice.filter({ hasText: "フォローを解除しました" }).waitFor();
  assert.deepEqual(writes, [{ action: "create", user: "2", target: "90" }, { action: "destroy", user: "2", target: "90" }]);
  step("プロフィールで、別アカウントからフォロー・解除する");

  await opener.click();
  await option.waitFor();
  await page.evaluate(() => {
    history.pushState({}, "", "/target_b");
    document.querySelector("#native").setAttribute("aria-label", "@target_bさんをフォロー");
  });
  await menu.waitFor({ state: "hidden" });
  await page.evaluate(() => { history.pushState({}, "", "/home"); document.body.append(document.createElement("i")); });
  await opener.waitFor({ state: "detached" });
  step("別のプロフィールへ移ると一覧を閉じ、プロフィール以外では表示しない");

  assert.deepEqual(wrongHeaders, []);
  assert.deepEqual(pageErrors, []);
  console.log("PASS");
} finally {
  await context?.close().catch(() => {});
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
