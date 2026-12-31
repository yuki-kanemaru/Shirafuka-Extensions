import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { combine, emptyRecord, mergeHead, savedAt, select, syncAccount } from "../src/bookmarks/bookmarks-core.js";

const context = vm.createContext({ URL, URLSearchParams });
vm.runInContext(await readFile(new URL("../src/content/x-account-net.js", import.meta.url), "utf8"), context);
const Net = context.ShirafukaXAccountNet;
const plain = (value) => JSON.parse(JSON.stringify(value));
const item = (n, extra = {}) => ({ id: String(n), sort: String(1000 + n), text: `post ${n}`, media: [], ...extra });

// 新しい順の一覧を、2件ずつ返すX側の代わり。
function server(list) {
  const reads = [];
  return {
    list,
    reads,
    failAt: null,
    async readPage(cursor) {
      reads.push(cursor);
      if (this.failAt === reads.length) throw new Error("切断");
      const from = Number(cursor ?? 0);
      return { items: this.list.slice(from, from + 2), cursor: from + 2 < this.list.length ? String(from + 2) : null };
    }
  };
}

async function sync(remote, record, full = false) {
  let saved = record;
  const run = syncAccount({ record, full, readPage: (cursor) => remote.readPage(cursor), save: async (next) => { saved = next; } });
  const error = await run.then(() => null, (reason) => reason);
  return { saved, error };
}
const ids = (record) => record.items.map(({ id }) => id);

test("初回は最後まで読み、途中で止まったら続きから読む", async () => {
  const remote = server([5, 4, 3, 2, 1].map((n) => item(n)));
  remote.failAt = 2;
  const first = await sync(remote, emptyRecord({ userId: "1" }));
  assert.equal(first.error.message, "切断");
  assert.deepEqual(ids(first.saved), ["5", "4"]);
  assert.equal(first.saved.complete, false);
  const second = await sync(remote, first.saved);
  assert.equal(second.error, null);
  assert.deepEqual(ids(second.saved), ["5", "4", "3", "2", "1"]);
  assert.equal(second.saved.complete, true);
  assert.deepEqual(remote.reads, [null, "2", null, "2", "4"]);
});

test("2回目以降は新しい分だけ読み、読んだ範囲でXから消えたものを外す", async () => {
  const old = { ...emptyRecord({ userId: "1" }), items: [6, 5, 4, 3, 2, 1].map((n) => item(n)), complete: true };
  const remote = server([8, 7, 6, 4, 3, 2, 1].map((n) => item(n)));
  const { saved } = await sync(remote, old);
  assert.deepEqual(ids(saved), ["8", "7", "6", "4", "3", "2", "1"]);
  assert.equal(remote.reads.length, 2);
});

test("保存済みにつながる前に止まったら、抜けを作らないよう保存しない", async () => {
  const old = { ...emptyRecord({ userId: "1" }), items: [item(1)], complete: true };
  const remote = server([6, 5, 4, 3, 2, 1].map((n) => item(n)));
  remote.failAt = 2;
  const { saved, error } = await sync(remote, old);
  assert.ok(error);
  assert.deepEqual(ids(saved), ["1"]);
  assert.deepEqual(ids((await sync(remote, saved)).saved), ["6", "5", "4", "3", "2", "1"]);
});

test("全件の読み直しは、最後まで読めたときだけ置き換える", async () => {
  const old = { ...emptyRecord({ userId: "1" }), items: [5, 4, 3, 2, 1].map((n) => item(n)), complete: true };
  const remote = server([5, 4, 3, 1].map((n) => item(n)));
  remote.failAt = 2;
  assert.deepEqual(ids((await sync(remote, old, true)).saved), ["5", "4", "3", "2", "1"]);
  remote.failAt = null;
  assert.deepEqual(ids((await sync(remote, old, true)).saved), ["5", "4", "3", "1"]);
});

test("Xですべて消えたら空にする", async () => {
  const old = { ...emptyRecord({ userId: "1" }), items: [item(1)], complete: true };
  assert.deepEqual(ids((await sync(server([]), old)).saved), []);
});

test("保存し直した投稿は新しい位置へ移す", () => {
  const moved = { ...item(1), sort: "2000" };
  assert.deepEqual(mergeHead([item(3), item(2), item(1)], [moved, item(3)]).map(({ id }) => id), ["1", "3", "2"]);
});

test("同じ投稿を1つにまとめ、絞り込みと並べ替えができる", () => {
  const records = [
    { userId: "a", items: [item(3, { text: "ＡＩの話", name: "太郎", screenName: "taro", postedAt: 1 }), item(1, { unavailable: true, media: undefined })] },
    { userId: "b", items: [{ ...item(3), sort: "5000" }, item(2, { media: [{ type: "video", url: "u" }], postedAt: 9 }), item(1, { postedAt: 5, text: "見える" })] }
  ];
  const posts = combine(records);
  assert.equal(posts.length, 3);
  assert.deepEqual(posts.find(({ id }) => id === "3").owners.map(({ userId }) => userId), ["a", "b"]);
  assert.equal(posts.find(({ id }) => id === "1").text, "見える");
  const list = (options) => select(posts, options).map(({ id }) => id);
  assert.deepEqual(list({}), ["3", "2", "1"]);
  assert.deepEqual(list({ order: "saved-old" }), ["1", "2", "3"]);
  assert.deepEqual(list({ order: "posted" }), ["2", "1", "3"]);
  assert.deepEqual(list({ userId: "a" }), ["3", "1"]);
  assert.deepEqual(list({ query: "ai @TARO" }), ["3"]);
  assert.deepEqual(list({ media: "any" }), ["2"]);
  assert.deepEqual(list({ media: "photo" }), []);
});

test("並び順の番号からブックマークした日時を読む", () => {
  assert.equal(new Date(savedAt("1886021347435773613")).toISOString().slice(0, 13), "2026-12-30T17");
});

const entry = (result, id = "90") => ({ entry_id: `tweet-${id}`, sort_index: "1886021347435773613", content: { itemContent: { tweet_results: { rest_id: id, result } } } });
const timeline = (entries, owner = "2") => ({ data: { bookmark_timeline_v2: { timeline: { id: `BookmarksByTime-${owner}`, instructions: [{ entries }] } } } });
const user = { result: { core: { name: "太郎", screen_name: "taro" }, avatar: { image_url: "https://pbs.twimg.com/a.jpg" }, privacy: { protected: true } } };

test("応答から、持ち主・投稿・続きの位置を読む", () => {
  const post = {
    core: { user_results: user },
    details: { created_at_ms: 5, full_text: "a &amp;lt; https://t.co/link https://t.co/media" },
    url_entities: [{ url: "https://t.co/link", display_url: "example.com" }],
    media_entities2: [{ type: "animated_gif", media_url_https: "https://pbs.twimg.com/m.jpg" }, { type: "photo", media_url_https: "javascript:alert(1)" }],
    quoted_tweet_results: { result: { tweet: { core: { user_results: user }, details: { full_text: "引用元" } } } }
  };
  const page = plain(Net.parseBookmarks(timeline([
    entry({ tweet: post }),
    entry(undefined, "91"),
    { entry_id: "cursor-bottom-1", sort_index: "1", content: { value: "next" } }
  ])));
  assert.equal(page.ownerId, "2");
  assert.equal(page.cursor, "next");
  assert.deepEqual(page.items[1], { id: "91", sort: "1886021347435773613", unavailable: true });
  const [first] = page.items;
  assert.equal(first.text, "a &lt; example.com");
  assert.equal(first.screenName, "taro");
  assert.equal(first.isProtected, true);
  assert.deepEqual(first.media, [{ type: "video", url: "https://pbs.twimg.com/m.jpg" }]);
  assert.equal(first.quote.text, "引用元");
  assert.equal(Net.parseBookmarks({ errors: [] }), null);
  assert.deepEqual(plain(Net.parseBookmarks(timeline([]))), { ownerId: "2", items: [], cursor: null });
});

test("問い合わせのIDを、Xのコードから読み直せる", () => {
  const source = "x={params:{id:`newId`,metadata:{},name:`BookmarkTimeline`,operationKind:`query`,text:null,providedVariables:{__relay_internal__pv__viewerisloggedin:a,__relay_internal__pv__other:b}}},y={params:{id:`del-1`,metadata:{},name:`BookmarkDelete`,operationKind:`mutation`,text:null}}";
  const query = Net.parseBookmarkQuery(source);
  assert.deepEqual(plain(query), { id: "newId", flags: ["__relay_internal__pv__viewerisloggedin", "__relay_internal__pv__other"] });
  assert.equal(Net.parseBookmarkDeleteId(source), "del-1");
  assert.equal(Net.parseBookmarkQuery(""), null);
  const url = new URL(Net.bookmarkPath(query, "c"), "https://x.com");
  assert.deepEqual(JSON.parse(url.searchParams.get("variables")), { count: 100, cursor: "c", "__relay_internal__pv__viewerisloggedin": true, "__relay_internal__pv__other": false });
});
