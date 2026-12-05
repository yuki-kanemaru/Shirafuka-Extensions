import test from "node:test";
import assert from "node:assert/strict";
import { createTabIndicator } from "../src/bridge/tab-indicator.js";

const ANCHOR = "chrome-extension://test/src/bridge/group-anchor.html";

// 1枚だけのグループを自動解除するブラウザ（soloDissolves）を再現する最小のタブAPI。
function fakeApi({ soloDissolves }) {
  let nextTab = 100, nextGroup = 1;
  const tabs = new Map([[1, { id: 1, windowId: 9, index: 0, groupId: -1, pinned: false, incognito: false, url: "https://example.com/" }]]);
  const groups = new Map();
  const local = {}, session = {};
  const store = (obj) => ({
    get: async (key) => (key in obj ? { [key]: obj[key] } : {}),
    set: async (value) => { Object.assign(obj, value); },
    remove: async (key) => { delete obj[key]; },
  });
  const dissolve = () => {
    for (const [id] of groups) {
      const members = [...tabs.values()].filter((tab) => tab.groupId === id);
      if (members.length === 0 || (soloDissolves && members.length === 1)) {
        members.forEach((tab) => { tab.groupId = -1; });
        groups.delete(id);
      }
    }
  };
  return {
    tabMap: tabs, groups, local,
    runtime: { getURL: (path) => `chrome-extension://test/${path}` },
    storage: { local: store(local), session: store(session) },
    tabGroups: {
      TAB_GROUP_ID_NONE: -1,
      get: async (id) => { const group = groups.get(id); if (!group) throw new Error("no group"); return { ...group }; },
      update: async (id, props) => { Object.assign(groups.get(id), props); setTimeout(dissolve, 10); return groups.get(id); },
    },
    tabs: {
      get: async (id) => { const tab = tabs.get(id); if (!tab) throw new Error("no tab"); return { ...tab }; },
      query: async ({ groupId } = {}) => [...tabs.values()].filter((tab) => groupId === undefined || tab.groupId === groupId).map((tab) => ({ ...tab })),
      create: async ({ windowId, index, url }) => { const tab = { id: nextTab++, windowId, index, groupId: -1, pinned: false, incognito: false, url }; tabs.set(tab.id, tab); return { ...tab }; },
      remove: async (id) => { tabs.delete(id); dissolve(); },
      group: async ({ tabIds }) => { const id = nextGroup++; groups.set(id, { id, title: "", color: "grey", collapsed: false }); tabIds.forEach((tabId) => { tabs.get(tabId).groupId = id; }); return id; },
      ungroup: async (tabIds) => { tabIds.forEach((tabId) => { const tab = tabs.get(tabId); if (tab) tab.groupId = -1; }); dissolve(); },
    },
  };
}

const live = () => true;
const noFallback = async () => true;

test("1枚のグループが残るブラウザでは目印タブを開かない", async () => {
  const api = fakeApi({ soloDissolves: false });
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.deepEqual(result, { group: "created", fallback: false });
  assert.equal([...api.tabMap.values()].some((tab) => tab.url === ANCHOR), false);
  await mark(null);
  assert.equal(api.tabMap.get(1).groupId, -1);
});

test("1枚のグループが自動解除されるブラウザでは目印タブと2枚でグループを作り、終了時に閉じる", async () => {
  const api = fakeApi({ soloDissolves: true });
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.deepEqual(result, { group: "created", fallback: false, stage: "anchor" });
  const anchor = [...api.tabMap.values()].find((tab) => tab.url === ANCHOR);
  assert.ok(anchor);
  assert.equal(anchor.groupId, api.tabMap.get(1).groupId);
  assert.notEqual(anchor.groupId, -1);
  assert.equal(api.local.browserBridgeTabIndicatorNeedsAnchor, true);

  await mark(null);
  assert.equal([...api.tabMap.values()].some((tab) => tab.url === ANCHOR), false);
  assert.equal(api.tabMap.get(1).groupId, -1);
  assert.equal(api.groups.size, 0);
});

test("グループIDが振り直されても、自分のタブだけのDSHグループなら採用して終了時に解除する", async () => {
  const api = fakeApi({ soloDissolves: false });
  const update = api.tabGroups.update;
  api.tabGroups.update = async (id, props) => {
    const result = await update(id, props);
    // Vivaldiのタブスタック化を模して、同じ名前・色のまま新しいIDへ移す。
    setTimeout(() => {
      const moved = { ...api.groups.get(id), id: 50 };
      api.groups.delete(id);
      api.groups.set(50, moved);
      for (const tab of api.tabMap.values()) if (tab.groupId === id) tab.groupId = 50;
    }, 20);
    return result;
  };
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.equal(result.group, "created");
  assert.equal(api.tabMap.get(1).groupId, 50);
  await mark(null);
  assert.equal(api.tabMap.get(1).groupId, -1);
});

test("グループが残っていてもタブのgroupIdが未所属なら表示されていないとみなし、ページ内表示に切り替える", async () => {
  const api = fakeApi({ soloDissolves: false });
  const get = api.tabs.get;
  // Vivaldi 8.3 のように、グループがあっても tab.groupId を -1 と返す（画面には出ない）。
  api.tabs.get = async (id) => ({ ...(await get(id)), groupId: -1 });
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.equal(result.group, "failed");
  assert.equal(result.fallback, true);
  assert.equal([...api.tabMap.values()].some((tab) => tab.url === ANCHOR), false);
});

function vivaldiApi({ denyUpdate = false } = {}) {
  const api = fakeApi({ soloDissolves: true });
  for (const tab of api.tabMap.values()) tab.vivExtData = JSON.stringify({ panelId: "keep" });
  const create = api.tabs.create;
  api.tabs.create = async (props) => {
    const tab = await create(props);
    api.tabMap.get(tab.id).vivExtData = "";
    return { ...tab, vivExtData: "" };
  };
  api.tabs.update = async (id, { vivExtData }) => {
    if (denyUpdate) throw new Error("denied");
    api.tabMap.get(id).vivExtData = vivExtData;
    return { ...api.tabMap.get(id) };
  };
  return api;
}

test("Vivaldiでは独自のタブ情報で目印タブとタブスタックを作り、終了時に元へ戻す", async () => {
  const api = vivaldiApi();
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.deepEqual(result, { group: "created", fallback: false, stage: "vivaldi-stack" });
  const own = JSON.parse(api.tabMap.get(1).vivExtData);
  assert.equal(own.panelId, "keep");
  assert.equal(own.fixedGroupTitle, "DSH");
  const anchor = [...api.tabMap.values()].find((tab) => tab.url === ANCHOR);
  assert.equal(JSON.parse(anchor.vivExtData).group, own.group);
  assert.equal(api.groups.size, 0);

  await mark(null);
  assert.deepEqual(JSON.parse(api.tabMap.get(1).vivExtData), { panelId: "keep" });
  assert.equal([...api.tabMap.values()].some((tab) => tab.url === ANCHOR), false);
});

test("Vivaldiのタブ情報を書き換えられなければ目印タブを閉じてページ内表示に切り替える", async () => {
  const api = vivaldiApi({ denyUpdate: true });
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.deepEqual(result, { group: "failed", fallback: true, stage: "vivaldi-update-denied" });
  assert.equal([...api.tabMap.values()].some((tab) => tab.url === ANCHOR), false);
  assert.deepEqual(JSON.parse(api.tabMap.get(1).vivExtData), { panelId: "keep" });
});

test("学習済みなら最初から目印タブを使い、ユーザーが他のタブを足したグループは解除しない", async () => {
  const api = fakeApi({ soloDissolves: true });
  api.local.browserBridgeTabIndicatorNeedsAnchor = true;
  const mark = createTabIndicator(api);
  const result = await mark({ tabId: 1 }, live, noFallback);
  assert.equal(result.group, "created");
  const groupId = api.tabMap.get(1).groupId;
  const other = await api.tabs.create({ windowId: 9, index: 5, url: "https://other.example/" });
  api.tabMap.get(other.id).groupId = groupId;

  await mark(null);
  assert.equal([...api.tabMap.values()].some((tab) => tab.url === ANCHOR), false);
  assert.equal(api.tabMap.get(1).groupId, groupId);
});
