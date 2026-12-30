// 拡張機能をロードしたChromiumと模擬のx.comで、別アカウントでのフォローを確認する。
// 実際のXへは一切通信しない。実行: node tests/browser/x-follow.mjs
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

// 2026-12-30に実際のXで確認したプロフィールの構造のうち、頼る部分だけを再現する。
const html = `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>X</title>
<style>body{font-family:sans-serif;background:#000;color:#fff}.row{display:flex;justify-content:flex-end;width:560px;padding:12px}.row button[data-testid]{height:36px;margin-left:8px}</style>
<script src="https://abs.twimg.com/responsive-web/client-web/main.test.js"></script></head>
<body><div data-testid="primaryColumn"><div class="row" id="row"><button data-testid="userActions" aria-label="もっと見る">…</button>
<div data-testid="placementTracking"><div><button id="native" data-testid="90-follow" aria-label="フォロー @Target_A">フォロー</button></div></div></div>
<div data-testid="UserCell"><button data-testid="80-follow" aria-label="フォロー @suggested">フォロー</button></div><div style="height:2000px"></div></div>
<script>
const x = new XMLHttpRequest();
x.open("GET", "/i/api/graphql/q/HomeTimeline");
x.setRequestHeader("authorization", "Bearer test");
x.setRequestHeader("x-csrf-token", "csrf");
x.send();
</script></body></html>`;

const { chromium } = loadPlaywright();
const userDataDir = await mkdtemp(path.join(tmpdir(), "shirafuka-x-follow-"));
let context;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: findChromiumExecutable(),
    headless: true,
    viewport: { width: 900, height: 600 },
    args: [`--disable-extensions-except=${root}`, `--load-extension=${root}`, "--no-first-run", "--no-default-browser-check"]
  });
  await context.addCookies([
    { name: "twid", value: "u%3D1", domain: "x.com", path: "/", secure: true },
    { name: "ct0", value: "csrf", domain: "x.com", path: "/", secure: true }
  ]);

  const names = { 1: "main_acc", 2: "sub_acc", 3: "work_acc", 4: "alt_acc" };
  const relations = new Map(); // "閲覧元:相手" → 状態
  const writes = [];
  const wrongHeaders = [];
  let loggedIn = [1, 2, 3, 4];
  let reply = "ok"; // ok / refuse（400） / lost（応答も反映もなし） / dropped（応答だけ届かない）
  let delay = 0;
  await context.route("https://abs.twimg.com/**", (route) => route.fulfill({
    contentType: "text/javascript",
    headers: { "access-control-allow-origin": "*" },
    body: 'window.q={queryId:"v",operationName:"Viewer",operationType:"query",metadata:{featureSwitches:["f"],fieldToggles:["t"]}};'
  }));
  await context.route("https://x.com/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const user = request.headers()["x-web-auth-multi-user-id"] ?? null;
    const json = (value, status = 200) => route.fulfill({ status, json: value });
    // 閲覧中のアカウント自身や、ログインしていないIDを指定した通信があってはならない。
    if (user && (user === "1" || !loggedIn.includes(Number(user)))) wrongHeaders.push(url.pathname);
    if (url.pathname.endsWith("/multi/list.json")) {
      return json({ users: loggedIn.map((id) => ({ user_id: String(id), screen_name: names[id], name: names[id] })) });
    }
    if (url.pathname.endsWith("/Viewer")) return json({ data: { viewer: { user_results: { result: { rest_id: user } } } } });
    if (url.pathname.endsWith("/friendships/show.json")) {
      const source = url.searchParams.get("source_id");
      const target = url.searchParams.get("target_id");
      assert.equal(source, user);
      const state = relations.get(`${source}:${target}`);
      return json({ relationship: {
        source: { id_str: source, following: state === "following", following_requested: state === "requested", blocked_by: state === "blocked" },
        target: { id_str: target }
      } });
    }
    const action = /\/friendships\/(create|destroy)\.json$/.exec(url.pathname)?.[1];
    if (action) {
      const target = new URLSearchParams(request.postData()).get("user_id");
      writes.push({ action, user, target, method: request.method() });
      if (delay) await new Promise((resolve) => { setTimeout(resolve, delay); });
      if (reply === "refuse") return json({ errors: [{ message: "制限されています" }] }, 403);
      if (reply === "lost") return route.abort();
      relations.set(`${user}:${target}`, action === "create" ? (target === "91" ? "requested" : "following") : "none");
      if (reply === "dropped") return route.abort();
      return json({ id_str: target, following: false }); // 実際のXと同じく、直後の応答は前の状態。
    }
    if (url.pathname.startsWith("/i/api/")) return json({});
    return route.fulfill({ contentType: "text/html", body: html });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  await page.goto("https://x.com/target_a");
  const step = (name) => console.log(`✔ ${name}`);
  const opener = page.locator(".sx-follow-open");
  const menu = page.locator(".sx-follow .sx-menu");
  const option = (name) => menu.locator(".sx-option", { hasText: `@${name}` });
  const notice = page.locator(".sx-notice p");
  const open = async () => { await opener.click(); await menu.locator(".sx-option").first().waitFor(); };
  const shot = async (name) => {
    await mkdir(path.join(root, "output", "playwright"), { recursive: true });
    await page.screenshot({ path: path.join(root, "output", "playwright", name) });
  };

  relations.set("3:90", "following");
  relations.set("4:90", "blocked");
  await opener.waitFor();
  assert.equal(await opener.count(), 1);
  assert.equal(await page.locator("[data-testid=UserCell] .sx-follow").count(), 0);
  step("プロフィール本人のボタンの横だけに付ける");

  await open();
  assert.deepEqual(await menu.locator(".sx-sub").allTextContents(), ["@sub_acc", "@work_acc", "@alt_acc"]);
  assert.deepEqual(await menu.locator(".sx-state").allTextContents(), ["フォロー", "フォロー中", "ブロックされています"]);
  assert.equal(await option("alt_acc").isDisabled(), true);
  assert.equal(writes.length, 0);
  const pillHeight = async () => (await option("work_acc").locator(".sx-state").boundingBox()).height;
  const normalHeight = await pillHeight();
  await option("work_acc").hover();
  assert.equal(await pillHeight(), normalHeight);
  await shot("x-follow-menu.png");
  step("閲覧中以外のアカウントを、フォローの状態付きで並べる");

  await option("sub_acc").click();
  await notice.filter({ hasText: "@sub_acc で @Target_A をフォローしました" }).waitFor();
  assert.deepEqual(writes, [{ action: "create", user: "2", target: "90", method: "POST" }]);
  assert.equal(await page.locator("#native").getAttribute("data-testid"), "90-follow");
  await shot("x-follow-done.png");
  step("選んだアカウントで1回だけフォローし、元のボタンは変えない");

  await open();
  await option("sub_acc").click();
  await menu.locator(".sx-confirm").waitFor();
  assert.equal(writes.length, 1);
  await shot("x-follow-confirm.png");
  await menu.locator(".sx-cancel").click();
  await option("sub_acc").waitFor();
  assert.equal(writes.length, 1);
  await option("sub_acc").click();
  await menu.locator(".sx-danger").click();
  await notice.filter({ hasText: "フォローを解除しました" }).waitFor();
  assert.deepEqual(writes.at(-1), { action: "destroy", user: "2", target: "90", method: "POST" });
  assert.equal(writes.length, 2);
  step("確認してから解除し、やめれば送らない");

  await open();
  delay = 1200;
  await option("sub_acc").click();
  await page.keyboard.press("Escape");
  await opener.click();
  await menu.getByText("処理中です").waitFor();
  assert.equal(await menu.locator(".sx-option").count(), 0);
  await notice.filter({ hasText: "をフォローしました" }).waitFor();
  assert.equal(writes.length, 3);
  delay = 0;
  relations.set("2:90", "none");
  step("処理中は次の操作を受け付けない");

  await open();
  reply = "refuse";
  await option("sub_acc").click();
  await notice.filter({ hasText: "失敗しました。制限されています" }).waitFor();
  assert.equal(writes.length, 4);
  await open();
  reply = "lost";
  await option("sub_acc").click();
  await notice.filter({ hasText: "結果を確認できません" }).waitFor({ timeout: 15000 });
  assert.equal(writes.length, 5);
  await open();
  reply = "dropped";
  await option("sub_acc").click();
  await notice.filter({ hasText: "をフォローしました" }).waitFor();
  assert.equal(writes.length, 6);
  reply = "ok";
  step("失敗・結果不明でも再送せず、反映を確認できたときだけ成功とする");

  relations.set("2:90", "none");
  await open();
  loggedIn = [1, 3, 4];
  await option("sub_acc").click();
  await notice.filter({ hasText: "ログインを確認できませんでした" }).waitFor();
  assert.equal(writes.length, 6);
  loggedIn = [1, 2, 3, 4];
  step("ログアウト済みのアカウントでは送らない");

  await open();
  await page.evaluate(() => {
    history.pushState({}, "", "/locked_b");
    const button = document.querySelector("#native");
    button.dataset.testid = "91-follow";
    button.setAttribute("aria-label", "フォロー @locked_b");
  });
  await menu.waitFor({ state: "hidden" });
  await open();
  await option("sub_acc").click();
  await notice.filter({ hasText: "@locked_b にフォローを申請しました" }).waitFor();
  assert.deepEqual(writes.at(-1), { action: "create", user: "2", target: "91", method: "POST" });
  await open();
  assert.equal(await option("sub_acc").locator(".sx-state").textContent(), "申請中");
  assert.equal(await option("sub_acc").isDisabled(), true);
  await page.keyboard.press("Escape");
  step("別のプロフィールへ移ると一覧を閉じ、新しい相手へ送る");

  await page.evaluate(() => { history.pushState({}, "", "/home"); document.body.append(document.createElement("i")); });
  await opener.waitFor({ state: "detached" });
  step("プロフィール以外では表示しない");

  const extensionId = await (async () => {
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    return new URL(worker.url()).host;
  })();
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/src/popup/popup.html`);
  await popup.waitForFunction(() => document.querySelector("#feature-x-follow").checked);
  const toggle = popup.locator("label[for=feature-x-follow]");
  await page.evaluate(() => { history.pushState({}, "", "/locked_b"); document.body.append(document.createElement("i")); });
  await opener.waitFor();
  await toggle.click();
  await opener.waitFor({ state: "detached" });
  assert.equal(await popup.locator("#feature-x-account").isChecked(), true);
  await toggle.click();
  await opener.waitFor();
  await open();
  step("ポップアップから、投稿の機能とは別にオン・オフできる");

  assert.deepEqual(wrongHeaders, []);
  assert.deepEqual(pageErrors, []);
  console.log("PASS");
} finally {
  await context?.close().catch(() => {});
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
