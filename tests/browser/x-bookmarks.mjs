// 拡張機能をロードしたChromiumと模擬のx.comで、全アカウントのブックマークまとめを確認する。
// 実際のXへは一切通信しない。実行: node tests/browser/x-bookmarks.mjs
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

// 新しいUIの「履歴」ページと、以前からのUIのブックマークページのうち、頼る部分だけを再現する。
const newUi = `<main style="width:600px"><header data-page-header=""><div style="display:grid;grid-template-columns:1fr auto 1fr;height:53px;align-items:center"><div></div><h1>履歴</h1><div style="display:flex;justify-content:flex-end;gap:4px"><button data-slot="xds-button" aria-label="ブックマークを検索">検</button></div></div></header></main>`;
const oldUi = '<div data-testid="primaryColumn" style="width:600px;height:900px;border:1px solid #ccc">ブックマーク</div>';
// 以前からのUIでも、ブックマークが「履歴」の中にある画面。
const oldHistory = (likes) => `<div data-testid="primaryColumn" style="position:relative;margin-left:150px;width:600px;height:900px;border:1px solid #ccc"><h2 style="position:absolute;left:72px;top:0">履歴</h2><button id="search" style="position:absolute;right:12px;top:8px;width:36px;height:36px">検</button><nav role="tablist" style="padding-top:60px"><a role="tab" href="/i/history" aria-selected="${!likes}">ブックマーク</a> <a role="tab" href="/i/history/likes" aria-selected="${likes}">いいね</a></nav></div>`;
const html = (body) => `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>X</title><style>body{margin:0;background:#fff}</style></head><body>${body}
<script>
window.early = false;
setTimeout(() => { window.early = Boolean(document.querySelector(".sx-bookmarks")); document.querySelectorAll("main button[data-slot]").forEach((node) => { node.__reactFiber$test = {}; }); }, 700);
fetch("/i/api/graphql/q/HomeTimeline", { headers: new Headers({ authorization: "Bearer test", "x-csrf-token": "csrf" }) });
</script></body></html>`;

const { chromium } = loadPlaywright();
const userDataDir = await mkdtemp(path.join(tmpdir(), "shirafuka-x-bookmarks-"));
let context;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: findChromiumExecutable(),
    headless: true,
    viewport: { width: 900, height: 800 },
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--no-first-run", "--no-default-browser-check"]
  });
  await context.addCookies([
    { name: "twid", value: "u%3D1", domain: "x.com", path: "/", secure: true },
    { name: "ct0", value: "csrf", domain: "x.com", path: "/", secure: true }
  ]);

  const base = Date.UTC(2026, 11, 1);
  const saved = (minutes) => String(BigInt(base + minutes * 60000) << 20n);
  const post = (id, minutes, text, media = null) => ({ id: String(id), sort: saved(minutes), text, media });
  // main_acc（閲覧中）は130件、sub_acc は3件（うち1件は main_acc と同じ）、empty_acc は0件。
  const bookmarks = {
    1: Array.from({ length: 130 }, (_, i) => post(1000 + i, 500 - i, `メインの投稿${i}`)),
    2: [post(2001, 600, "サブだけの投稿 <b>太字ではない</b>", "photo"), post(1000, 400, "メインの投稿0"), post(2002, 1, "サブの動画", "video")],
    3: []
  };
  const reads = [];
  const deletes = [];
  const wrongHeaders = [];
  let loggedIn = [1, 2, 3];
  let deleteMode = "ok"; // ok / refuse / lost
  let failAfter = Infinity;
  let wrongOwner = false;
  let slow = 0;
  const names = { 1: "main_acc", 2: "sub_acc", 3: "empty_acc" };
  await context.route("https://pbs.twimg.com/**", (route) => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#9ab"/></svg>' }));
  await context.route("https://x.com/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const header = request.headers()["x-web-auth-multi-user-id"] ?? null;
    const json = (value, status = 200) => route.fulfill({ status, json: value });
    if (header && (header === "1" || !loggedIn.includes(Number(header)))) wrongHeaders.push(url.pathname);
    const user = header ?? "1";
    if (url.pathname.endsWith("/multi/list.json")) {
      return json({ users: loggedIn.map((id) => ({ user_id: String(id), screen_name: names[id], name: names[id] })) });
    }
    if (url.pathname.endsWith("/friendships/show.json")) return json({ relationship: { source: { id_str: user }, target: {} } });
    if (url.pathname.endsWith("/BookmarkTimeline")) {
      const { cursor, count } = JSON.parse(url.searchParams.get("variables"));
      reads.push({ user, cursor: cursor ?? null });
      if (slow) await new Promise((resolve) => { setTimeout(resolve, slow); });
      if (reads.length > failAfter) return json({ errors: [{ message: "Rate limit" }] }, 429);
      const from = Number(cursor ?? 0);
      const items = bookmarks[user].slice(from, from + count);
      const entries = items.map(({ id, sort, text, media }) => ({ entry_id: `tweet-${id}`, sort_index: sort, content: { itemContent: { tweet_results: { rest_id: id, result: {
        core: { user_results: { result: { core: { name: "投稿者", screen_name: "writer" }, avatar: { image_url: "https://pbs.twimg.com/profile_images/a.jpg" } } } },
        details: { created_at_ms: base, full_text: text },
        media_entities2: media ? [{ type: media, media_url_https: "https://pbs.twimg.com/media/a.jpg" }] : []
      } } } } }));
      if (items.length > 0) entries.push({ entry_id: "cursor-bottom-1", sort_index: "1", content: { value: String(from + items.length) } });
      return json({ data: { bookmark_timeline_v2: { timeline: { id: `BookmarksByTime-${wrongOwner ? 9 : user}`, instructions: [{ entries }] } } } });
    }
    if (url.pathname.endsWith("/BookmarkDelete")) {
      const { tweetId } = request.postDataJSON().variables;
      deletes.push({ user, tweetId });
      if (deleteMode === "refuse") return json({ errors: [{ message: "制限されています" }] }, 403);
      if (deleteMode === "lost") return route.abort();
      bookmarks[user] = bookmarks[user].filter(({ id }) => id !== tweetId);
      return json({ data: { tweet_bookmark_delete: "Done" } });
    }
    if (url.pathname.startsWith("/i/api/")) return json({});
    return route.fulfill({ contentType: "text/html", body: html(url.searchParams.has("old") ? oldHistory(url.pathname.endsWith("/likes")) : url.pathname.startsWith("/i/bookmarks") ? oldUi : newUi) });
  });

  const step = (name) => console.log(`✔ ${name}`);
  const pageErrors = [];
  const watch = (target) => { target.on("pageerror", (error) => pageErrors.push(String(error))); return target; };
  const shot = async (target, name) => {
    await mkdir(path.join(root, "output", "playwright"), { recursive: true });
    await target.screenshot({ path: path.join(root, "output", "playwright", name) });
  };

  const x = watch(await context.newPage());
  const opener = x.locator(".sx-bookmarks button");
  await x.goto("https://x.com/i/bookmarks");
  await opener.waitFor();
  const column = await x.locator("[data-testid=primaryColumn]").boundingBox();
  const floating = await opener.boundingBox();
  assert.ok(floating.x > column.x && floating.x + floating.width < column.x + column.width);
  await x.goto("https://x.com/i/history?old");
  await opener.waitFor();
  const [place, search, heading] = await Promise.all([opener, x.locator("#search"), x.locator("h2")].map((node) => node.boundingBox()));
  assert.ok(place.x > heading.x + heading.width && place.x + place.width < search.x);
  await shot(x, "x-bookmarks-button-old.png");
  await x.goto("https://x.com/i/history/likes?old");
  await x.waitForTimeout(1500);
  assert.equal(await opener.count(), 0);
  await x.goto("https://x.com/i/history");
  await opener.waitFor();  assert.equal(await x.evaluate(() => window.early), false);
  assert.equal(await x.locator("header .sx-bookmarks").count(), 1);
  await shot(x, "x-bookmarks-button.png");
  await x.evaluate(() => { history.pushState({}, "", "/i/history/likes"); document.body.append(document.createElement("i")); });
  await opener.waitFor({ state: "detached" });
  await x.evaluate(() => { history.pushState({}, "", "/i/history"); document.body.append(document.createElement("i")); });
  await opener.waitFor();
  step("新旧どちらのブックマークページにもボタンを出し、「いいね」には出さない");

  const opened = context.waitForEvent("page");
  await opener.click();
  const page = watch(await opened);
  page.on("dialog", (dialog) => dialog.accept());
  await page.waitForURL(/^chrome-extension:\/\/\w+\/src\/bookmarks\/bookmarks\.html$/);
  const status = page.locator("#status");
  const card = (text) => page.locator(".post", { hasText: text });
  const updated = () => status.filter({ hasText: "に更新しました" }).waitFor();
  await updated();
  assert.equal(await page.locator("#count").textContent(), "132件");
  assert.deepEqual(reads.filter(({ user }) => user === "1").map(({ cursor }) => cursor), [null, "100", "130"]);
  assert.deepEqual(await page.locator("#account option").allTextContents(), ["全アカウント", "@main_acc（130件）", "@sub_acc（3件）", "@empty_acc（0件）"]);
  assert.match(await page.locator(".post").first().textContent(), /サブだけの投稿 <b>太字ではない<\/b>/);
  assert.equal(await page.locator(".post b").count(), 0);
  assert.equal(await page.locator('.post[data-id="1000"] .owner').count(), 2);
  assert.equal(await page.locator(".post").first().locator("a.open").getAttribute("href"), "https://x.com/writer/status/2001");
  await shot(page, "x-bookmarks-page.png");
  step("専用ページを開き、全アカウント分を保存した順に1つへまとめる");

  assert.equal(await page.locator(".post").count(), 50);
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForFunction(() => document.querySelectorAll(".post").length >= 100);
  await page.locator("#query").fill("サブ 動画");
  await page.waitForFunction(() => document.querySelectorAll(".post").length === 1);
  assert.equal(await page.locator("#count").textContent(), "132件中 1件");
  await page.locator("#query").fill("");
  await page.locator("#media").selectOption("any");
  assert.equal(await page.locator(".post").count(), 2);
  await page.locator("#media").selectOption("");
  await page.locator("#account").selectOption("2");
  assert.equal(await page.locator(".post").count(), 3);
  await page.locator("#order").selectOption("saved-old");
  assert.match(await page.locator(".post").first().textContent(), /サブの動画/);
  await page.locator("#order").selectOption("saved");
  await page.locator("#account").selectOption("");
  step("検索・絞り込み・並べ替えができ、下へ進むと続きを出す");

  bookmarks[1].unshift(post(3000, 700, "あとから増えた投稿"));
  let before = reads.length;
  await page.locator("#sync").click();
  await card("あとから増えた投稿").waitFor();
  await updated();
  assert.deepEqual(reads.slice(before).filter(({ user }) => user !== "3"), [{ user: "1", cursor: null }, { user: "2", cursor: null }]);
  step("2回目からは新しい分だけを読む");

  const reading = page.locator('.post[data-id="1070"]');
  while (await reading.count() === 0) {
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await page.waitForTimeout(100);
  }
  await reading.locator(".remove").click();
  const position = (await reading.boundingBox()).y;
  bookmarks[1].unshift(post(3001, 701, "読んでいる間に増えた投稿"));
  slow = 400;
  await page.locator("#sync").click();
  await reading.getByRole("button", { name: "削除する" }).click();
  await reading.locator(".confirm", { hasText: "読み込み中です" }).waitFor();
  await updated();
  await page.waitForFunction(() => document.querySelector("#count").textContent === "134件");
  slow = 0;
  assert.equal(deletes.length, 0);
  assert.equal(await reading.locator(".confirm").count(), 1);
  assert.ok(Math.abs((await reading.boundingBox()).y - position) < 3);
  await reading.getByRole("button", { name: "やめる" }).click();
  bookmarks[1].shift();
  await page.locator("#sync").click();
  await page.waitForFunction(() => document.querySelector("#count").textContent === "133件");
  step("更新しても、読んでいた位置と開いている削除の確認を保つ");

  const target = page.locator('.post[data-id="1000"]');
  await target.locator(".remove").click();
  assert.equal(deletes.length, 0);
  await target.getByRole("button", { name: "やめる" }).click();
  assert.equal(await target.locator(".confirm").count(), 0);
  await target.locator(".remove").click();
  await shot(page, "x-bookmarks-confirm.png");
  await target.getByRole("button", { name: "@sub_acc から削除" }).click();
  await status.filter({ hasText: "@sub_acc のブックマークから削除しました" }).waitFor();
  assert.deepEqual(deletes, [{ user: "2", tweetId: "1000" }]);
  assert.equal(await target.locator(".owner").count(), 1);
  await target.locator(".remove").click();
  await target.getByRole("button", { name: "削除する" }).click();
  await target.waitFor({ state: "detached" });
  assert.deepEqual(deletes.at(-1), { user: "1", tweetId: "1000" });
  step("確認してから、選んだアカウントだけで削除する");

  const other = card("サブの動画");
  await page.locator("#account").selectOption("2");
  for (const [mode, message] of [["refuse", "削除できませんでした。制限されています"], ["lost", "削除できたか確認できませんでした"]]) {
    deleteMode = mode;
    const count = deletes.length;
    await other.locator(".remove").click();
    await other.getByRole("button", { name: "削除する" }).click();
    await status.filter({ hasText: message }).waitFor();
    assert.equal(deletes.length, count + 1);
    assert.equal(await other.count(), 1);
  }
  deleteMode = "ok";
  await page.locator("#account").selectOption("");
  step("失敗や結果不明では、再送も一覧からの削除もしない");

  bookmarks[1] = bookmarks[1].filter(({ id }) => id !== "1129");
  await page.locator("#more summary").click();
  before = reads.length;
  failAfter = reads.length + 1;
  await page.locator("#sync-full").click();
  await status.filter({ hasText: "上限に達しました" }).waitFor();
  assert.match(await page.locator("#count").textContent(), /^132件$/);
  failAfter = Infinity;
  await page.locator("#more summary").click();
  await page.locator("#sync-full").click();
  await updated();
  assert.equal(await page.locator("#count").textContent(), "131件");
  step("全件の読み直しは、途中で止まれば前の一覧を残し、成功すればXで消した分も消える");

  wrongOwner = true;
  await page.locator("#sync").click();
  await status.filter({ hasText: "別のアカウントのブックマークが返された" }).waitFor();
  assert.equal(await page.locator("#count").textContent(), "131件");
  wrongOwner = false;
  loggedIn = [1, 3];
  await page.locator("#sync").click();
  await updated();
  assert.equal(await card("サブだけの投稿").count(), 1);
  await card("サブだけの投稿").locator(".remove").click();
  const count = deletes.length;
  await card("サブだけの投稿").getByRole("button", { name: "削除する" }).click();
  await status.filter({ hasText: "ログインを確認できませんでした" }).waitFor();
  assert.equal(deletes.length, count);
  loggedIn = [1, 2, 3];
  step("別アカウントの応答は使わず、ログアウト済みのアカウントでは削除しない");

  await x.close();
  await page.reload();
  await status.filter({ hasText: "Xのタブが開かれていません" }).waitFor();
  assert.equal(await page.locator("#count").textContent(), "131件");
  step("Xのタブがなくても、保存済みの一覧は見られる");

  const popup = watch(await context.newPage());
  await popup.goto(new URL("/src/popup/popup.html", page.url()).href);
  await popup.waitForFunction(() => document.querySelector("#feature-x-bookmarks").checked);
  assert.equal(new URL(await popup.locator("#open-bookmarks").evaluate((node) => node.href)).pathname, "/src/bookmarks/bookmarks.html");
  const again = watch(await context.newPage());
  await again.goto("https://x.com/i/history");
  const button = again.locator(".sx-bookmarks button");
  await button.waitFor();
  await popup.locator("label[for=feature-x-bookmarks]").click();
  await button.waitFor({ state: "detached" });
  await page.locator("#sync").click();
  await status.filter({ hasText: "オフになっています" }).waitFor();
  await popup.locator("label[for=feature-x-bookmarks]").click();
  await button.waitFor();
  await page.locator("#more summary").click();
  await page.locator("#clear").click();
  await status.filter({ hasText: "保存した一覧を消しました" }).waitFor();
  assert.equal(await page.locator("#count").textContent(), "0件");
  step("ポップアップでオン・オフでき、保存した一覧を消せる");

  assert.deepEqual(wrongHeaders, []);
  assert.deepEqual(pageErrors, []);
  console.log("PASS");
} finally {
  await context?.close().catch(() => {});
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
