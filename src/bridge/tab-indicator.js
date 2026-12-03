const TITLE = 'DSH';
const COLOR = 'orange';
const KEY = 'browserBridgeTabIndicator';

// 既存のグループや他のタブには触れない。ユーザーがグループを変更した場合も所有権を手放す。
export function createTabIndicator(api) {
  let tail = Promise.resolve();
  let owned = null;
  async function clear() {
    const entry = owned ?? (await api.storage?.session?.get(KEY))?.[KEY];
    if (!entry) return;
    const group = await api.tabGroups.get(entry.groupId).catch(() => null);
    const tabs = group ? await api.tabs.query({ groupId: entry.groupId }) : [];
    if (group?.title === TITLE && group.color === COLOR && !group.collapsed && !group.shared && tabs.length === 1 && tabs[0].id === entry.tabId) {
      await api.tabs.ungroup([entry.tabId]);
    }
    await api.storage?.session?.remove(KEY);
    owned = null;
  }
  function enqueue(fn) {
    const result = tail.then(fn);
    tail = result.catch(() => {});
    return result;
  }
  return (target, isLive, fallback) => enqueue(async () => {
    try {
      if (api.tabGroups && api.tabs.group && api.tabs.ungroup) {
        await clear();
        if (!target || !isLive()) return;
        const tab = await api.tabs.get(target.tabId);
        if (isLive() && tab.groupId === -1 && !tab.pinned && !tab.incognito) {
          const groupId = await api.tabs.group({ tabIds: [target.tabId] });
          try {
            await api.tabGroups.update(groupId, { title: TITLE, color: COLOR });
          } catch (error) {
            const tabs = await api.tabs.query({ groupId });
            if (tabs.length === 1 && tabs[0].id === target.tabId) await api.tabs.ungroup([target.tabId]);
            throw error;
          }
          owned = { tabId: target.tabId, groupId };
          await api.storage?.session?.set({ [KEY]: owned });
          if (!isLive()) await clear();
          return;
        }
      }
    } catch { /* 未対応のブラウザや移動中のタブにはページ内表示を使う。 */ }
    if (target && isLive()) await fallback();
  });
}
