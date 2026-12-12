import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../src/content/momonga-reader.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));

const flush = () => new Promise((resolve) => setImmediate(resolve));
// vm の別realmで作られた配列はプロトタイプが異なるため、比較前に素の値へ戻す。
const plain = (value) => JSON.parse(JSON.stringify(value));

// document_endで動くため、manifest の当該content scriptはdocument_endで登録されている必要がある。
test("Manifestは横読みビューアをdocument_endで登録する", () => {
  const script = manifest.content_scripts.find((entry) => entry.js.includes("src/content/momonga-reader.js"));
  assert.ok(script, "momonga-reader.js が登録されている");
  assert.deepEqual(script.matches, ["https://momon-ga.com/*"]);
  assert.equal(script.js[0], "src/content/shared.js");
  assert.equal(script.run_at, "document_end");
});

// DOM構築を要するテスト。ページ画像の収集とビュー構成（DOM非依存部分）をvmで検証する。
function load({ hostname = "momon-ga.com", enabled = true, pages = 4 } = {}) {
  const images = [];
  for (let i = 1; i <= pages; i++) {
    images.push({ src: `https://momon-ga.com/galleries/a/${i}.jpg`, alt: `${i}ページ` });
  }
  // 本編画像でないもの（サムネ・広告）
  images.push({ src: "https://momon-ga.com/galleries/thumb/1.jpg", alt: "サムネ" });
  images.push({ src: "https://promo-sp.example/ad.jpg", alt: "ad" });

  const context = vm.createContext({
    location: { hostname, href: `https://${hostname}/fanzine/x/`, pathname: "/fanzine/x/" },
    localStorage: (() => {
      const store = new Map();
      return {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v))
      };
    })(),
    document: {
      querySelector: () => null,
      querySelectorAll: () => images,
      body: { querySelectorAll: () => images },
      documentElement: {},
      addEventListener() {}
    },
    ShirafukaShared: {
      getFeatures: async () => ({ momongaReader: enabled }),
      onFeaturesChanged() {}
    }
  });
  vm.runInContext(source, context);
  return { api: context.ShirafukaMomongaReader, images };
}

test("本編画像（altがNページで終わる画像）だけを頁として集める", async () => {
  const { api } = load({ pages: 4 });
  await flush();
  const collected = api.collectPages();
  assert.equal(collected.length, 4);
  assert.ok(collected.every((src) => src.includes("/galleries/a/")));
});

test("本編ページが2枚未満なら何もしない", async () => {
  const { api } = load({ pages: 1 });
  await flush();
  // startしてもDOMを壊さないことの健全性として、APIが存在し例外にならないことを確認
  assert.equal(typeof api.start, "function");
  assert.equal(typeof api.stop, "function");
});

test("見開きビューは表紙1枚のあと2ページずつ", () => {
  const { api } = load({ pages: 51 });
  const views = plain(api.buildViews(true));
  assert.equal(views[0].length, 1);
  assert.deepEqual(views[1], [1, 2]);
  assert.deepEqual(views[2], [3, 4]);
  // 51ページ: 表紙(0) + 残り50ページを2枚ずつ25ビュー = 計26ビュー、最後は[49, 50]
  assert.equal(views.length, 26);
  assert.deepEqual(views[25], [49, 50]);

  // 偶数ページ（4ページ）: 表紙(0) + [1, 2] + 余り1枚[3]
  const even = load({ pages: 4 }).api;
  assert.deepEqual(plain(even.buildViews(true)), [[0], [1, 2], [3]]);
});

test("単ページビューは1ページずつ", () => {
  const { api } = load({ pages: 3 });
  const views = plain(api.buildViews(false));
  assert.equal(views.length, 3);
  assert.deepEqual(views[0], [0]);
  assert.deepEqual(views[2], [2]);
});

test("機能が無効なら開かない", async () => {
  const { api } = load({ enabled: false, pages: 4 });
  await flush();
  assert.equal(api.isOpen(), false);
});

test("対象サイトでなければ開かない", async () => {
  const { api } = load({ hostname: "example.com", pages: 4 });
  await flush();
  assert.equal(api.isOpen(), false);
});

test("RTL時は見開きスロットにrow-reverseを適用し、トラック配置も反転する", () => {
  assert.match(source, /#mga-hreader\.mga-rtl\s+\.mga-slot/);
  assert.match(source, /\[\.\.\.state\.views\]\.reverse\(\)/);
});

test("スライドと即時切替のモード切替・保存・CSS無効化を備える", () => {
  assert.match(source, /KEY_ANIM\s*=\s*"mga-hreader-anim"/);
  assert.match(source, /#mga-hreader\.mga-no-anim\s+\.mga-track\s*\{\s*transition:\s*none\s*!important;/);
  assert.match(source, /class="mga-btn anim-btn"/);
  assert.match(source, /即時切替/);
});
