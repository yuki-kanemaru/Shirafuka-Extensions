const TITLE = 'DSH';
const COLOR = 'orange';
const KEY = 'browserBridgeTabIndicator';
// 1枚だけのグループを自動解除するブラウザ（Vivaldiのタブスタックなど）を覚えておく。
const ANCHOR_KEY = 'browserBridgeTabIndicatorNeedsAnchor';
const ANCHOR_PATH = 'src/bridge/group-anchor.html';
const SETTLE_MS = 350;

// 既存のグループや他のタブには触れない。ユーザーがグループを変更した場合も所有権を手放す。
// 1枚だけのグループが残らないブラウザでは、拡張自身の目印タブを隣に開き、2枚でグループを作る。
export function createTabIndicator(api) {
  let tail = Promise.resolve();
  let owned = null;
  const anchorUrl = () => api.runtime?.getURL?.(ANCHOR_PATH) ?? null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  async function removeAnchor(anchorTabId) {
    if (!Number.isInteger(anchorTabId)) return;
    const anchor = await api.tabs.get(anchorTabId).catch(() => null);
    const url = anchorUrl();
    // 自分が開いた目印ページのままのときだけ閉じる。URLが見えない場合は記録したIDを信頼する。
    const visible = anchor?.url ?? anchor?.pendingUrl;
    if (anchor && url && (visible === undefined || anchor.url === url || anchor.pendingUrl === url)) await api.tabs.remove(anchorTabId).catch(() => {});
  }

  // 拡張の再読み込みなどで記録が消えた目印タブを閉じる。拡張自身のページだけが対象。
  async function sweepAnchors(keep) {
    const url = anchorUrl();
    if (!url) return;
    const tabs = await api.tabs.query({}).catch(() => []);
    await Promise.all(tabs.filter((tab) => tab.id !== keep && (tab.url === url || tab.pendingUrl === url))
      .map((tab) => api.tabs.remove(tab.id).catch(() => {})));
  }

  const parseExt = (value) => {
    if (typeof value !== 'string') return null;
    if (value === '') return {};
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch { return null; }
  };

  // Vivaldiのタブスタックは独自のタブ情報（vivExtData の group / fixedGroupTitle）で管理される。
  // 共有前の値を記録し、自分が付けたスタックIDのままなら元の値へ戻す。
  async function restoreVivaldi(tabId, entry) {
    if (!Number.isInteger(tabId)) return;
    const tab = await api.tabs.get(tabId).catch(() => null);
    const current = parseExt(tab?.vivExtData);
    if (!current || current.group !== entry.stackId) return;
    const original = parseExt(entry.originalExt?.[tabId]) ?? {};
    const restored = { ...current };
    for (const field of ['group', 'fixedGroupTitle']) {
      if (field in original) restored[field] = original[field];
      else delete restored[field];
    }
    await api.tabs.update(tabId, { vivExtData: JSON.stringify(restored) }).catch(() => {});
  }

  async function clear() {
    const entry = owned ?? (await api.storage?.session?.get(KEY))?.[KEY];
    if (!entry) { await sweepAnchors(); return; }
    if (entry.vivaldi) {
      await restoreVivaldi(entry.tabId, entry);
      await restoreVivaldi(entry.anchorTabId, entry);
      await removeAnchor(entry.anchorTabId);
      await api.storage?.session?.remove(KEY);
      owned = null;
      return;
    }
    const group = await api.tabGroups.get(entry.groupId).catch(() => null);
    const tabs = group ? await api.tabs.query({ groupId: entry.groupId }) : [];
    const ours = new Set([entry.tabId, entry.anchorTabId].filter(Number.isInteger));
    const untouched = group?.title === TITLE && group.color === COLOR && !group.collapsed && !group.shared && tabs.every((tab) => ours.has(tab.id));
    await removeAnchor(entry.anchorTabId);
    // Vivaldiではグループ内のタブを照会しても空のことがあるため、空なら共有タブの解除だけ試みる。
    if (untouched && (tabs.length === 0 || tabs.some((tab) => tab.id === entry.tabId))) await api.tabs.ungroup([entry.tabId]).catch(() => {});
    await api.storage?.session?.remove(KEY);
    owned = null;
  }

  function enqueue(fn) {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  }

  async function needsAnchor() {
    return (await api.storage?.local?.get(ANCHOR_KEY).catch(() => null))?.[ANCHOR_KEY] === true;
  }

  // グループを作って名前・色を付け、少し待ってから残っているかを確かめる。
  async function tryGroup(target, tab, isLive, withAnchor) {
    let anchorTabId = null;
    if (withAnchor) {
      const url = anchorUrl();
      if (!url) return { ok: false, stage: 'anchor-create' };
      const anchor = await api.tabs.create({ windowId: tab.windowId, index: tab.index + 1, active: false, url });
      anchorTabId = anchor.id;
    }
    const tabIds = withAnchor ? [target.tabId, anchorTabId] : [target.tabId];
    let groupId;
    try {
      groupId = await api.tabs.group({ tabIds });
    } catch (error) {
      await removeAnchor(anchorTabId);
      throw error;
    }
    owned = { tabId: target.tabId, groupId, anchorTabId };
    await api.storage?.session?.set({ [KEY]: owned });
    try {
      await api.tabGroups.update(groupId, { title: TITLE, color: COLOR });
    } catch {
      await clear();
      return { ok: false, stage: 'group-update' };
    }
    // Vivaldiなどはタブスタックへの反映が遅れたり、グループIDを振り直したりする。数回確かめる。
    const none = api.tabGroups.TAB_GROUP_ID_NONE ?? -1;
    let stage = 'verify-group-gone';
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await sleep(SETTLE_MS);
      if (!isLive()) { await clear(); return { ok: false, stage: 'not-live' }; }
      // Vivaldi 8.3 はグループが残っていても tab.groupId を -1 と返し、画面にも表示しない（VB-133204）。
      // その場合は表示されていないので失敗として扱う。
      const original = await api.tabGroups.get(groupId).catch(() => null);
      const current = await api.tabs.get(target.tabId).catch(() => null);
      const currentGroupId = current?.groupId;
      const confirmed = Number.isInteger(currentGroupId) && currentGroupId !== none
        ? await api.tabGroups.get(currentGroupId).catch(() => null) : null;
      if (confirmed?.title === TITLE && confirmed.color === COLOR) {
        const members = await api.tabs.query({ groupId: currentGroupId });
        const ours = new Set([target.tabId, anchorTabId].filter(Number.isInteger));
        // 自分の2枚だけが入った「DSH」グループなら、IDが変わっていても採用する。
        if (members.every((member) => ours.has(member.id))) {
          if (currentGroupId !== groupId) {
            owned = { tabId: target.tabId, groupId: currentGroupId, anchorTabId };
            await api.storage?.session?.set({ [KEY]: owned });
          }
          return { ok: true, regrouped: currentGroupId !== groupId };
        }
        stage = 'verify-foreign-members';
        continue;
      }
      stage = currentGroupId === none || currentGroupId == null
        ? (original ? 'verify-tab-ungrouped' : 'verify-group-gone')
        : confirmed ? (confirmed.title !== TITLE ? 'verify-title' : 'verify-color')
          : 'verify-tab-other-group';
    }
    await clear();
    return { ok: false, stage };
  }

  // Vivaldi 8.3 の tabGroups API は画面のタブスタックへ反映されない（VB-133204）。
  // Vivaldi独自のタブ情報を直接書き換え、目印タブと2枚でタブスタックを作る。
  async function tryVivaldiStack(target, tab, isLive) {
    const own = parseExt(tab.vivExtData);
    if (!own) return { ok: false, stage: 'vivaldi-ext-parse' };
    if (own.group) return { ok: false, stage: 'vivaldi-existing' };
    const url = anchorUrl();
    if (!url || typeof globalThis.crypto?.randomUUID !== 'function') return { ok: false, stage: 'vivaldi-anchor' };
    const anchor = await api.tabs.create({ windowId: tab.windowId, index: tab.index + 1, active: false, url });
    const stackId = globalThis.crypto.randomUUID();
    const anchorTab = await api.tabs.get(anchor.id).catch(() => anchor);
    const originalExt = { [target.tabId]: tab.vivExtData, [anchor.id]: typeof anchorTab.vivExtData === 'string' ? anchorTab.vivExtData : '' };
    owned = { vivaldi: true, tabId: target.tabId, anchorTabId: anchor.id, stackId, originalExt };
    await api.storage?.session?.set({ [KEY]: owned });
    const write = async (tabId, base) => {
      const next = { ...(parseExt(base) ?? {}), group: stackId, fixedGroupTitle: TITLE };
      await api.tabs.update(tabId, { vivExtData: JSON.stringify(next) });
    };
    try {
      await write(target.tabId, tab.vivExtData);
      await write(anchor.id, originalExt[anchor.id]);
    } catch {
      await clear();
      return { ok: false, stage: 'vivaldi-update-denied' };
    }
    await sleep(SETTLE_MS);
    if (!isLive()) { await clear(); return { ok: false, stage: 'not-live' }; }
    const check = await api.tabs.get(target.tabId).catch(() => null);
    if (parseExt(check?.vivExtData)?.group === stackId) return { ok: true };
    await clear();
    return { ok: false, stage: 'vivaldi-not-applied' };
  }

  return (target, isLive, fallback) => enqueue(async () => {
    let group = 'unsupported';
    // 診断用の段階コード。固定値だけを返し、エラー本文やページ由来の文字列は含めない。
    let stage = 'api-missing';
    try {
      if (api.tabGroups && api.tabs.group && api.tabs.ungroup) {
        group = 'failed';
        stage = 'clear';
        await clear();
        if (!target || !isLive()) return;
        stage = 'tab-get';
        const tab = await api.tabs.get(target.tabId);
        const ungrouped = tab.groupId === (api.tabGroups.TAB_GROUP_ID_NONE ?? -1) || tab.groupId == null;
        group = tab.pinned ? 'pinned' : !ungrouped ? 'existing' : 'failed';
        stage = tab.pinned ? 'pinned' : !ungrouped ? 'existing' : tab.incognito ? 'incognito' : 'not-live';
        let vivaldiStage = null;
        if (isLive() && ungrouped && !tab.pinned && !tab.incognito && typeof tab.vivExtData === 'string') {
          const stack = await tryVivaldiStack(target, tab, isLive);
          if (stack.ok) return { group: 'created', fallback: false, stage: 'vivaldi-stack' };
          vivaldiStage = stack.stage;
        }
        if (isLive() && ungrouped && !tab.pinned && !tab.incognito && vivaldiStage) {
          // 標準のタブグループは Vivaldi 8.3 で表示されないため、試さずページ内表示へ切り替える。
          stage = vivaldiStage;
        } else if (isLive() && ungrouped && !tab.pinned && !tab.incognito) {
          const anchorFirst = await needsAnchor();
          stage = anchorFirst ? 'anchor-create' : 'group-create';
          let result = await tryGroup(target, tab, isLive, anchorFirst);
          const dissolved = ['verify-group-gone', 'verify-tab-ungrouped', 'verify-tab-other-group'].includes(result.stage);
          if (!result.ok && !anchorFirst && dissolved && isLive()) {
            // 1枚だけのグループが自動解除された。次回からは最初から目印タブを使う。
            await api.storage?.local?.set({ [ANCHOR_KEY]: true }).catch(() => {});
            stage = 'anchor-create';
            const fresh = await api.tabs.get(target.tabId);
            result = await tryGroup(target, fresh, isLive, true);
            if (result.ok) return { group: 'created', fallback: false, stage: 'anchor' };
          } else if (result.ok) {
            return { group: 'created', fallback: false, ...(anchorFirst ? { stage: 'anchor' } : {}) };
          }
          stage = (anchorFirst || stage === 'anchor-create') ? `anchor-${result.stage}` : result.stage;
        }
      }
    } catch { /* 未対応のブラウザや移動中のタブにはページ内表示を使う。 */ }
    if (target && isLive()) {
      const fallbackApplied = await fallback().then((applied) => applied === true, () => false);
      return { group, fallback: fallbackApplied, stage };
    }
  });
}
