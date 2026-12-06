// 拡張機能をロードしたChromiumでmomon-ga.comの広告が消えるかを確認する。
// 実行: node tests/browser/momonga-adblock.mjs
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");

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
  const versions = readdirSync(base)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
  for (const name of versions) {
    const exe = path.join(base, name, "chrome-win64", "chrome.exe");
    if (existsSync(exe)) return exe;
  }
  return undefined;
}

const { chromium } = loadPlaywright();
const userDataDir = await mkdtemp(path.join(tmpdir(), "shirafuka-momonga-"));

let context;
try {
  context = await chromium.launchPersistentContext(userDataDir, {
    executablePath: findChromiumExecutable(),
    headless: true,
    viewport: { width: 1280, height: 900 },
    args: [
      `--disable-extensions-except=${root}`,
      `--load-extension=${root}`,
      "--no-first-run",
      "--no-default-browser-check"
    ]
  });

  const pages = [];
  for (const url of [
    "https://momon-ga.com/group/%E7%99%BD%E9%B3%B3%E5%B7%A5%E6%88%BF/",
    "https://momon-ga.com/fanzine/mo4201182/"
  ]) {
    const page = await context.newPage();
    const blocked = [];
    const errors = [];
    page.on("requestfailed", (request) => {
      if (request.failure()?.errorText === "net::ERR_BLOCKED_BY_CLIENT") blocked.push(request.url());
    });
    page.on("pageerror", (error) => errors.push(String(error).slice(0, 120)));
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(9000);
    const result = await page.evaluate(() => ({
      slots: document.querySelectorAll(".pop--excl").length,
      slotWithScript: document.querySelectorAll(".pop--excl script").length,
      slotWithPrm: document.querySelectorAll(".pop--excl div[id^='prm_ad_']").length,
      prm: document.querySelectorAll("div[id^='prm_ad_'], div[id^='prm_ntv_']").length,
      prImages: document.querySelectorAll("img.pr_ig").length,
      promoImages: [...document.querySelectorAll("img")].filter((img) => /promo-sp/.test(img.src)).length,
      c4p19: document.querySelectorAll(".c4p19").length,
      galleryThumbs: document.querySelectorAll("a[href*='/fanzine/'] img").length,
      title: document.title
    }));
    pages.push({ url, page: result, blockedCount: blocked.length, pageErrors: errors.slice(0, 3) });
    await page.close();
  }

  console.log(JSON.stringify(pages, null, 2));

  // `.pop--excl` 自体は「Porn Dude」リンクなど本体側の用途にも使われるため、
  // 広告スクリプト由来の中身（script / prm_ad_* / pr_ig / click-tag）が残っていないことを判定基準にする。
  const ok = pages.every((entry) => entry.page.slotWithScript === 0 && entry.page.slotWithPrm === 0 && entry.page.prm === 0
    && entry.page.prImages === 0 && entry.page.promoImages === 0 && entry.page.c4p19 === 0 && entry.page.galleryThumbs > 0);
  console.log(ok ? "PASS: 広告は取り除かれ、作品サムネイルは表示されています。" : "FAIL: 広告が残っています。");
  process.exitCode = ok ? 0 : 1;
} finally {
  await context?.close().catch(() => {});
  await rm(userDataDir, { recursive: true, force: true }).catch(() => {});
}
