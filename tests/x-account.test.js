import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const context = vm.createContext({ URL, URLSearchParams });
for (const file of ["x-account-core.js", "x-account-net.js"]) {
  vm.runInContext(await readFile(new URL(`../src/content/${file}`, import.meta.url), "utf8"), context);
}
const Core = context.ShirafukaXAccountCore;
const Net = context.ShirafukaXAccountNet;
const plain = (value) => JSON.parse(JSON.stringify(value));

const accounts = [
  { userId: "1", screenName: "main_acc", name: "本垢", avatarUrl: "" },
  { userId: "2", screenName: "sub_acc", name: "サブ", avatarUrl: "" },
  { userId: "3", screenName: "my_sub", name: "Third", avatarUrl: "" }
];
const url = (operation) => `https://x.com/i/api/graphql/abc/${operation}`;
const body = (variables) => JSON.stringify({ variables });

test("Xにはページ側と隔離側のスクリプトを登録する", () => {
  const scripts = manifest.content_scripts.filter((script) => script.matches.includes("https://x.com/*"));
  assert.equal(scripts.length, 2);
  assert.deepEqual(scripts.map((script) => script.world ?? "ISOLATED"), ["MAIN", "ISOLATED"]);
  // 同じファイルを両方へ登録すると、片方でしか実行されない。
  const files = scripts.flatMap((script) => script.js);
  assert.equal(new Set(files).size, files.length);
  assert.ok(scripts.every((script) => script.run_at === "document_start"));
});

test("本文先頭の / と ／ だけを選択操作とみなす", () => {
  assert.deepEqual(plain(Core.parseSlash("/", 1)), { query: "", length: 1 });
  assert.deepEqual(plain(Core.parseSlash("／sub", 4)), { query: "sub", length: 4 });
  assert.deepEqual(plain(Core.parseSlash("/sub本文", 4)), { query: "sub", length: 4 });
  for (const value of ["", "a/", "https://x.com", "/a b", "//", "/a/b", " /a"]) {
    assert.equal(Core.parseSlash(value, value.length), null, value);
  }
});

test("IDと表示名で絞り込み、前方一致を優先する", () => {
  const ids = (query) => Core.filterAccounts(accounts, query).map((account) => account.userId).join();
  assert.equal(ids(""), "1,2,3");
  assert.equal(ids("SUB"), "2,3");
  assert.equal(ids("@main"), "1");
  assert.equal(ids("サブ"), "2");
  assert.equal(ids("none"), "");
});

test("アカウント一覧と閲覧中のIDを読み取る", () => {
  assert.deepEqual(plain(Net.parseAccounts({ users: [
    { user_id: "2", screen_name: "sub_acc", name: "サブ", avatar_image_url: "https://evil.example/a.png" },
    { user_id: "bad", screen_name: "x" }
  ] })), [accounts[1]]);
  assert.equal(Net.parseAccounts({}), null);
  assert.equal(Core.currentUserId("a=1; twid=u%3D123; b=2"), "123");
  assert.equal(Core.currentUserId("a=1"), null);
});

test("投稿の通信だけを見分け、対象外の投稿には理由を付ける", () => {
  assert.equal(Net.inspectPost(url("HomeTimeline"), body({ count: 20 })), null);
  assert.equal(Net.inspectPost("https://example.com/graphql/a/CreateTweet", body({ tweet_text: "a" })), null);
  const post = Net.inspectPost(url("CreateTweet"), body({ tweet_text: "a\r\nb ", media: { media_entities: [{ media_id: "9" }] } }));
  assert.deepEqual(plain(post), { text: "a\r\nb ", media: ["9"], unsupported: null });
  assert.ok(Net.inspectPost(url("CreateScheduledTweet"), body({ post_tweet_request: { status: "a" } })).unsupported);
  assert.ok(Net.inspectPost(url("CreateTweet"), body({ tweet_text: "a", card_uri: "card://1" })).unsupported);
  assert.equal(Net.inspectPost(url("CreateTweet"), "壊れた本文").text, null);
});

test("何も選んでいなければ通信に手を加えない", () => {
  const ledger = Core.createLedger();
  assert.equal(ledger.decide("a").action, "pass");
  ledger.record({ scope: "home", texts: ["a"] });
  assert.equal(ledger.decide("a").action, "pass");
  assert.equal(ledger.decide(null).action, "pass");
});

test("投稿欄ごとに本文と選択先を対応付ける", () => {
  const ledger = Core.createLedger();
  ledger.record({ scope: "home", texts: ["ホーム"], userId: "2" });
  ledger.record({ scope: "reply", texts: ["返信"] });
  assert.equal(ledger.decide("返信").action, "pass");
  assert.equal(ledger.decide("ホーム").userId, "2");
});

test("照合できない投稿・期限切れ・再送は止める", () => {
  let time = 0;
  const ledger = Core.createLedger(() => time);
  ledger.record({ scope: "home", texts: ["a"], userId: "2" });
  assert.equal(ledger.decide("b").reason, Core.REASON.UNMATCHED);
  assert.equal(ledger.decide(null).reason, Core.REASON.UNMATCHED);
  assert.equal(ledger.decide("a").action, "send");
  assert.equal(ledger.decide("a").reason, Core.REASON.ALREADY_SENT);
  ledger.record({ scope: "home", texts: ["c"], userId: "2" });
  time = Core.INTENT_TTL_MS;
  assert.equal(ledger.decide("c").reason, Core.REASON.EXPIRED);
});

test("連続ポストは全件の送信後に選択を解除する", () => {
  const ledger = Core.createLedger();
  ledger.record({ scope: "thread", texts: ["1", "2"], userId: "2" });
  const first = ledger.decide("1");
  assert.equal(ledger.succeed(first.intentId), null);
  const second = ledger.decide("2");
  assert.equal(second.userId, "2");
  assert.equal(ledger.succeed(second.intentId), "thread");
});

test("送信前に止めた投稿は、同じ操作の再試行で送れる", () => {
  const ledger = Core.createLedger();
  ledger.record({ scope: "home", texts: ["a"], userId: "2" });
  const first = ledger.decide("a");
  ledger.release(first.intentId, "a");
  assert.equal(ledger.decide("a").action, "send");
});

test("Xのコードから本人確認用の問い合わせを組み立てる", () => {
  const code = `{queryId:"Ab-1",operationName:"Viewer",operationType:"query",metadata:{featureSwitches:["f1","f2"],fieldToggles:["t1"]}}`;
  const url = new URL(Net.parseViewerPath(code), "https://x.com");
  assert.equal(url.pathname, "/graphql/Ab-1/Viewer");
  assert.deepEqual(JSON.parse(url.searchParams.get("features")), { f1: true, f2: true });
  assert.deepEqual(JSON.parse(url.searchParams.get("fieldToggles")), { t1: false });
  assert.equal(Net.parseViewerPath("別の内容"), null);
  assert.equal(Net.viewerUserId({ data: { viewer: { user_results: { result: { rest_id: "2" } } } } }), "2");
  assert.equal(Net.viewerUserId({ errors: [] }), null);
});

test("投稿IDを確認できたときだけ成功とする", () => {
  const ok = { data: { create_tweet: { tweet_results: { result: { rest_id: "5", core: { user_results: { result: { rest_id: "2" } } } } } } } };
  assert.deepEqual(plain(Net.parsePostResult(ok)), { status: "success", tweetId: "5", authorId: "2" });
  assert.equal(Net.parsePostResult({ errors: [{ message: "x" }] }).status, "failed");
  assert.equal(Net.parsePostResult(null).status, "unknown");
  assert.equal(Net.parsePostResult({ data: { create_tweet: {} } }).status, "unknown");
});

test("フォロー関係は、指定した2人の応答だけを使う", () => {
  const reply = (source, target = {}) => ({ relationship: { source: { id_str: "2", following: false, ...source }, target: { id_str: "9", ...target } } });
  const read = (json) => Net.parseRelationship(json, "2", "9");
  assert.equal(read(reply({})), "none");
  assert.equal(read(reply({ following: true })), "following");
  assert.equal(read(reply({ following_requested: true })), "requested");
  assert.equal(read(reply({ blocking: true })), "blocking");
  assert.equal(read(reply({ blocked_by: true })), "blocked");
  assert.equal(read(reply({ id_str: "1" })), null);
  assert.equal(read(reply({}, { id_str: "8" })), null);
  assert.equal(read(reply({ following: undefined })), null);
  assert.equal(read({ errors: [] }), null);
});

test("新しいUIの応答から、投稿IDと投稿者を読む", () => {
  const result = { rest_id: "9", result: { __typename: "Tweet", core: { user_results: { rest_id: "2" } } } };
  assert.deepEqual({ ...Net.parsePostResult({ data: { create_tweet: { tweet_results: result } } }) }, { status: "success", tweetId: "9", authorId: "2" });
  assert.deepEqual({ ...Net.parsePostResult({ data: { create_tweet: { tweet_results: {} } } }) }, { status: "unknown" });
});

test("Xが誰として扱ったかを関係の応答から読む", () => {
  assert.equal(Net.actingUserId({ relationship: { source: { id_str: "2" } } }), "2");
  assert.equal(Net.actingUserId({ errors: [] }), null);
});

test("形式を読み取れない添付は、持ち主を確認できないものとして扱う", () => {
  const post = Net.inspectPost("https://api.x.com/graphql/q/CreateTweet", JSON.stringify({ variables: { tweet_text: "a", media: { items: [1] } } }));
  assert.deepEqual([...post.media], [""]);
});

test("新しいUIでは、ユーザー名が一致する相手のIDだけを使う", () => {
  const json = { relationship: { target: { id_str: "90", screen_name: "Target_A" } } };
  assert.equal(Net.targetUserId(json, "target_a"), "90");
  assert.equal(Net.targetUserId(json, "other"), null);
  assert.equal(Net.targetUserId({}, "target_a"), null);
});
