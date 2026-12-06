import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = await readFile(new URL("../src/content/momonga-adblock.js", import.meta.url), "utf8");
const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const rules = JSON.parse(await readFile(new URL("../rules/adblock.json", import.meta.url), "utf8"));

const SLOT_SCRIPT = ".pop--excl:has(script)";
const SLOT_PRM = ".pop--excl:has(div[id^='prm_ad_']), .pop--excl:has(div[id^='prm_ntv_'])";
const SLOT_MEDIA = ".pop--excl:has(img.pr_ig), .pop--excl:has(a[href*='click-tag'])";
const SLOT_SELECTORS = [SLOT_SCRIPT, SLOT_PRM, SLOT_MEDIA];

// vmの別realmでも instanceof が通るよう、Elementをコンテキストへ渡して使う。
function load({ hostname = "momon-ga.com", enabled = true, slots = [], generated = [] } = {}) {
  const removed = [];
  const remove = (label) => function () {
    removed.push(label);
    this.removed = true;
  };

  class Element {}
  const slotElements = slots.map(() => {
    const element = new Element();
    element.remove = remove("slot");
    return element;
  });
  const generatedElements = generated.map(() => {
    const element = new Element();
    element.remove = remove("generated");
    element.matches = (selector) => selector.includes("prm_ad_");
    element.closest = () => null;
    return element;
  });

  const context = vm.createContext({
    Element,
    URL,
    location: { hostname, href: `https://${hostname}/` },
    document: {
      querySelectorAll: (selector) => {
        if (SLOT_SELECTORS.includes(selector)) return slotElements;
        if (selector.includes("prm_ad_")) return generatedElements;
        return [];
      }
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    ShirafukaShared: {
      getFeatures: async () => ({ momongaAdHide: enabled }),
      onFeaturesChanged() {}
    }
  });
  vm.runInContext(source, context);
  return { api: context.ShirafukaMomongaAdBlock, removed, slotElements, generatedElements };}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("start で静的スロットと生成済み広告を除去する", async () => {
  const { api, removed, slotElements, generatedElements } = load({ slots: [{}], generated: [{}] });
  await flush();
  api.start();
  // 3つのスロットセレクタが同じ要素に一致し、document側の走査でスロット→生成コンテナの順に除去される。
  assert.deepEqual(removed.sort(), ["generated", "slot", "slot", "slot"]);
  assert.equal(slotElements[0].removed, true);
  assert.equal(generatedElements[0].removed, true);
  api.stop();
});

test("無効なら何も除去しない", async () => {
  const { removed } = load({ enabled: false, slots: [{}] });
  await flush();
  assert.deepEqual(removed, []);
});

test("momon-ga.com 以外では動かない", async () => {
  const { removed } = load({ hostname: "example.com", slots: [{}] });
  await flush();
  assert.deepEqual(removed, []);
});

test("スクリプトはdocument_startを想定した防御的な除去を実装する", () => {
  assert.match(source, /MutationObserver/);
  assert.match(source, /pop--excl/);
  assert.match(source, /prm_ad_|prm_ntv_/);
  assert.match(source, /promo-sp\.com/);
});

test("Manifestはmomon-ga.comへコンテンツスクリプトを登録する", () => {
  const script = manifest.content_scripts.find((entry) => entry.js.includes("src/content/momonga-adblock.js"));
  assert.ok(script, "momonga-adblock.js が登録されている");
  assert.deepEqual(script.matches, ["https://momon-ga.com/*"]);
  assert.deepEqual(script.js, ["src/content/shared.js", "src/content/momonga-adblock.js"]);
  assert.equal(script.run_at, "document_start");
});

test("ManifestはdeclarativeNetRequestと広告ブロックルールを宣言する", () => {
  assert.ok(manifest.permissions.includes("declarativeNetRequest"));
  assert.ok(manifest.host_permissions.includes("https://momon-ga.com/*"));
  assert.deepEqual(manifest.declarative_net_request.rule_resources, [
    { id: "ruleset_adblock", enabled: true, path: "rules/adblock.json" }
  ]);
});

test("ルールはprom-spと広告スクリプト配信ドメインだけをブロックする", () => {
  assert.equal(rules.length, 2);
  assert.deepEqual(rules[0].condition.requestDomains, ["glimmersmugglingsullen.com"]);
  assert.ok(rules[0].condition.resourceTypes.includes("script"));
  assert.deepEqual(rules[1].condition.requestDomains, [
    "img.dsp.promo-sp.com",
    "js.ssp.promo-sp.com",
    "tr.dsp.promo-sp.com"
  ]);
  for (const rule of rules) {
    assert.equal(rule.action.type, "block");
  }
});
