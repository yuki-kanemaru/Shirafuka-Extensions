// 自動タブ操作は、認証済み接続で本人が全ウェブサイト権限を許可した場合だけ使う。
import { BridgeError, isRecord } from './connection.js';

export const TAB_CONTROL_ORIGINS = ['http://*/*', 'https://*/*'];
export const MAX_TABS = 40;
const HANDLE_MS = 120_000;
const LOCAL_SUFFIX = /(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|ts\.net)$/i;
export const isTabHandle = (value) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

export function ordinaryWebUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\x00-\x20\x7f\\]/u.test(value)) return null;
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes('@')) return null;
  try {
    const url = new URL(value);
    const host = url.hostname.replace(/\.$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !host.includes('.') || LOCAL_SUFFIX.test(host) ||
        /^[\d.]+$/.test(host) || host.includes(':') || ['52862', '52863', '52864'].includes(url.port)) return null;
    return url;
  } catch { return null; }
}

function tabUrl(tab, diagnostics = false) {
  return !tab?.incognito && (diagnostics || (!tab?.discarded && !tab?.frozen && !tab?.pendingUrl)) && Number.isInteger(tab?.id) ? ordinaryWebUrl(tab.url) : null;
}

export function tabLifecycle(tab, frame) {
  if (tab.discarded === true) return 'discarded';
  if (tab.frozen === true) return 'frozen';
  if (tab.pendingUrl || tab.status === 'loading') return 'loading';
  return frame?.url === tab.url && typeof frame.documentId === 'string' && frame.documentId ? 'ready' : 'unavailable';
}

export function trackedTab(ctx, tab, documentId) {
  const url = tabUrl(tab);
  if (!url || typeof documentId !== 'string' || !documentId) return null;
  for (const [handle, record] of ctx.tabHandles) {
    if (record.expiresAt <= Date.now() || record.tabId === tab.id) ctx.tabHandles.delete(handle);
  }
  while (ctx.tabHandles.size >= MAX_TABS * 2) ctx.tabHandles.delete(ctx.tabHandles.keys().next().value);
  const tabId = crypto.randomUUID();
  ctx.tabHandles.set(tabId, { tabId: tab.id, url: tab.url, documentId, expiresAt: Date.now() + HANDLE_MS });
  return { tabId, origin: url.origin, title: String(tab.title ?? '').slice(0, 200), active: tab.active === true };
}

export async function currentDocument(tabId) {
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId: 0 }).catch(() => null);
  return frame?.documentLifecycle === 'active' && ordinaryWebUrl(frame.url) ? frame : null;
}

export function validTabCommand(message) {
  if (!isTabHandle(message.id) || !isRecord(message.args) || !Number.isSafeInteger(message.deadline) || message.deadline <= Date.now()) return false;
  switch (message.action) {
    case 'list': return Object.keys(message.args).length === 0;
    case 'open': return Object.keys(message.args).length === 1 && ordinaryWebUrl(message.args.url) !== null;
    case 'use': return Object.keys(message.args).length === 1 && isTabHandle(message.args.tabId);
    default: return false;
  }
}

export async function executeTabCommand(ctx, command, isLive, startSharing) {
  const requireLive = () => {
    if (!isLive()) throw new BridgeError('タブ操作は取り消されました。');
  };
  const hostPermission = await chrome.permissions.contains({ origins: TAB_CONTROL_ORIGINS });
  requireLive();
  if (!hostPermission) throw new BridgeError('全ウェブサイトへのアクセスが許可されていません。');
  if (command.action === 'list') {
    const diagnostics = ctx.tabDiagnostics === true;
    const tabs = (await chrome.tabs.query({ windowType: 'normal' })).filter((tab) => tabUrl(tab, diagnostics));
    requireLive();
    const selected = tabs.sort((a, b) => Number(b.active) - Number(a.active)).slice(0, MAX_TABS);
    const frames = await Promise.all(selected.map((tab) => tabUrl(tab) ? currentDocument(tab.id) : null));
    requireLive();
    return { tabs: selected.flatMap((tab, index) => {
      const frame = frames[index];
      const lifecycle = tabLifecycle(tab, frame);
      const item = frame?.url === tab.url && (!diagnostics || lifecycle === 'ready') ? trackedTab(ctx, tab, frame.documentId) : null;
      if (!diagnostics) return item ? [item] : [];
      return [{ ...(item ?? { tabId: null, origin: tabUrl(tab, true).origin, title: String(tab.title ?? '').slice(0, 200), active: tab.active === true }), lifecycle, indicator: ctx.indicatorFor(tab.id) }];
    }) };
  }
  if (command.action === 'open') {
    const url = ordinaryWebUrl(command.args.url);
    const windows = await chrome.windows.getAll({ windowTypes: ['normal'] });
    const window = windows.filter((item) => !item.incognito && Number.isInteger(item.id)).sort((a, b) => Number(b.focused) - Number(a.focused))[0];
    requireLive();
    if (!url || !window) throw new BridgeError('通常のブラウザウィンドウを確認できません。');
    const created = await chrome.tabs.create({ windowId: window.id, url: url.href, active: false });
    // 読み込みが終わらなければタブは残す。失敗時に新規作成を再試行しない。
    for (;;) {
      requireLive();
      const tab = await chrome.tabs.get(created.id);
      const frame = tab.status === 'complete' && tabUrl(tab) ? await currentDocument(created.id) : null;
      requireLive();
      if (frame?.url && frame.url === tab.url) return trackedTab(ctx, tab, frame.documentId);
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
  }
  const candidate = ctx.tabHandles.get(command.args.tabId);
  if (!candidate || candidate.expiresAt <= Date.now()) throw new BridgeError('タブ選択の期限が切れました。一覧を取得し直してください。');
  const tab = await chrome.tabs.get(candidate.tabId);
  const frame = await currentDocument(candidate.tabId);
  requireLive();
  if (!tabUrl(tab) || tab.url !== candidate.url || frame?.url !== candidate.url || frame?.documentId !== candidate.documentId) throw new BridgeError('タブが移動しました。一覧を取得し直してください。');
  return { shareId: await startSharing(candidate, isLive) };
}
