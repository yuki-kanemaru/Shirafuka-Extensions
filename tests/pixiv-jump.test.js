import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../src/content/pixiv-jump.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));

function load({ search = "", pathname = "/jump.php", enabled = true } = {}) {
  const replaced = [];
  const context = vm.createContext({
    URL,
    URLSearchParams,
    location: { pathname, search, replace: (url) => replaced.push(url) },
    ShirafukaShared: { getFeatures: async () => ({ pixivDirectJump: enabled }) }
  });
  vm.runInContext(source, context);
  return { api: context.ShirafukaPixivJump, replaced };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
const melon = "https://www.melonbooks.co.jp/detail/detail.php?product_id=3409718";
const encoded = "?https%3A%2F%2Fwww.melonbooks.co.jp%2Fdetail%2Fdetail.php%3Fproduct_id%3D3409718";

test("URLエンコードされた行き先を取り出す", () => {
  const { api } = load();
  assert.equal(api.resolveJumpTarget(encoded), melon);
  assert.equal(api.resolveJumpTarget(`?url=${encodeURIComponent(melon)}`), melon);
});

test("http/https以外や壊れた値は移動しない", () => {
  const { api } = load();
  assert.equal(api.resolveJumpTarget(""), null);
  assert.equal(api.resolveJumpTarget("?javascript%3Aalert(1)"), null);
  assert.equal(api.resolveJumpTarget("?%E0%A4%A"), null);
  assert.equal(api.resolveJumpTarget("?not-a-url"), null);
});

test("有効なら確認ページを履歴に残さず移動する", async () => {
  const { replaced } = load({ search: encoded });
  await flush();
  assert.deepEqual(replaced, [melon]);
});

test("無効なら確認ページをそのまま表示する", async () => {
  const { replaced } = load({ search: encoded, enabled: false });
  await flush();
  assert.deepEqual(replaced, []);
});

test("Manifestはjump.phpだけに読み込む", () => {
  const script = manifest.content_scripts.find((entry) => entry.js.includes("src/content/pixiv-jump.js"));
  assert.ok(script);
  assert.deepEqual(script.matches, ["https://www.pixiv.net/jump.php*"]);
  assert.deepEqual(script.js, ["src/content/shared.js", "src/content/pixiv-jump.js"]);
  assert.equal(script.run_at, "document_start");
});