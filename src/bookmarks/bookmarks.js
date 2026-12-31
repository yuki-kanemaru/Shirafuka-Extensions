// 全アカウントのブックマークをまとめて見る専用ページ。
// 読み取りと削除は、開いているXのタブに頼む。認証情報はこのページでは扱わない。
import { combine, emptyRecord, select, syncAccount } from "./bookmarks-core.js";
import { clearRecords, loadRecords, saveRecord } from "./bookmarks-store.js";

const $ = (selector) => document.querySelector(selector);
const PAGE_SIZE = 50;
const PAUSE_MS = 400;

let records = new Map(); // userId → 保存済みの一覧
let rows = [];
let shown = 0;
let busy = false;

// ---- Xのタブとの通信 ----

class TabError extends Error {}

async function ask(tabId, message) {
  let response;
  try {
    response = await chrome.tabs.sendMessage(tabId, { type: "x-bookmarks:request", ...message }, { frameId: 0 });
  } catch {
    throw new TabError("Xのタブとつながりません。Xのタブを再読み込みしてから、もう一度お試しください。");
  }
  if (!response?.ok) throw new Error(response?.error ?? "Xのタブから応答がありません。");
  return response.value;
}

// 応答するXのタブを、最近使ったものから探す。
async function connect() {
  const tabs = (await chrome.tabs.query({ url: "https://x.com/*" })).filter((tab) => !tab.discarded);
  if (tabs.length === 0) throw new TabError("Xのタブが開かれていません。");
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  let failure = null;
  for (const tab of tabs) {
    try {
      const { accounts } = await ask(tab.id, { action: "accounts" });
      return { tabId: tab.id, accounts };
    } catch (error) {
      failure ??= error;
    }
  }
  throw failure;
}

// ---- 表示 ----

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  if (tag === "button") node.type = "button";
  return node;
}

function image(url, className = "") {
  if (!url) return el("span", className);
  const node = el("img", className);
  node.src = url;
  node.alt = "";
  node.loading = "lazy";
  return node;
}

function link(url, ...children) {
  const node = el("a", "open");
  node.href = url;
  node.target = "_blank";
  node.rel = "noopener noreferrer";
  node.append(...children);
  return node;
}

function setStatus(message, { error = false, openX = false } = {}) {
  const status = $("#status");
  status.classList.toggle("error", error);
  status.replaceChildren(message);
  if (openX) {
    const open = link("https://x.com/home", "Xを開く");
    status.append(" ", open, " を押し、Xが表示されてからこのページで「更新」を押してください。");
  }
}

const formatDate = (time) => (time ? new Date(time).toLocaleDateString("ja-JP", { year: "numeric", month: "numeric", day: "numeric" }) : "");
const nameOf = (userId) => `@${records.get(userId)?.screenName ?? "?"}`;

function renderMedia(media) {
  const box = el("div", media.length === 1 ? "media single" : "media");
  box.append(...media.slice(0, 4).map(({ type, url }) => {
    const item = el("span", type === "video" ? "video" : "");
    item.append(image(`${url}?name=small`));
    return item;
  }));
  return box;
}

function renderPost(post) {
  const card = el("article", "post");
  card.dataset.id = post.id;
  const url = `https://x.com/${post.screenName || "i"}/status/${post.id}`;
  const body = el("div", "body");
  const content = link(url);
  if (post.unavailable) {
    content.append(el("div", "text", "この投稿は表示できません。削除されたか、非公開になった可能性があります。"));
  } else {
    const head = el("div", "head");
    const lock = post.isProtected ? " 🔒" : "";
    head.append(el("span", "name", post.name), el("span", "sub", `@${post.screenName}${lock} · ${formatDate(post.postedAt)}`));
    content.append(head);
    if (post.title) content.append(el("div", "article", post.title));
    if (post.text) content.append(el("div", "text", post.text));
    if (post.media.length > 0) content.append(renderMedia(post.media));
    if (post.quote) {
      const quote = el("div", "quote");
      const quoteHead = el("div", "head");
      quoteHead.append(el("span", "name", post.quote.name), el("span", "sub", `@${post.quote.screenName}`));
      quote.append(quoteHead, el("div", "text", post.quote.text));
      content.append(quote);
    }
  }

  const foot = el("div", "foot");
  for (const { userId } of post.owners) {
    const owner = el("span", "owner");
    owner.append(image(records.get(userId)?.avatarUrl), nameOf(userId));
    foot.append(owner);
  }
  foot.append(`${formatDate(post.savedAt)} に保存`);
  const remove = el("button", "remove", "削除");
  remove.setAttribute("aria-label", "ブックマークから削除");
  foot.append(remove);
  body.append(content, foot);
  remove.addEventListener("click", () => {
    const opened = body.querySelector(".confirm");
    if (opened) opened.remove();
    else body.append(renderConfirm(post));
  });
  card.append(image(post.avatarUrl, "avatar"), body);
  return card;
}

function renderConfirm(post) {
  const box = el("div", "confirm");
  const several = post.owners.length > 1;
  box.append(el("p", "", several
    ? "どのアカウントのブックマークから削除しますか？"
    : `${nameOf(post.owners[0].userId)} のブックマークから削除しますか？`));
  const cancel = el("button", "", "やめる");
  cancel.addEventListener("click", () => box.remove());
  box.append(cancel, ...post.owners.map(({ userId }) => {
    const accept = el("button", "danger", several ? `${nameOf(userId)} から削除` : "削除する");
    accept.addEventListener("click", () => {
      if (busy) {
        box.querySelector("p").textContent = "読み込み中です。終わってから、もう一度押してください。";
        return;
      }
      box.querySelectorAll("button").forEach((button) => { button.disabled = true; });
      void removeBookmark(post.id, userId).then((removed) => {
        if (!removed) box.remove();
      });
    });
    return accept;
  }));
  return box;
}

// 下端に近づいたら続きを出す。
const bottomObserver = new IntersectionObserver((entries) => {
  if (entries.at(-1).isIntersecting && shown < rows.length) showMore();
}, { rootMargin: "800px" });

function showMore() {
  const next = rows.slice(shown, shown + PAGE_SIZE);
  shown += next.length;
  $("#list").append(...next.map(renderPost));
  // 下端が見えたままだと次の通知が来ないため、監視し直す。
  bottomObserver.unobserve($("#sentinel"));
  bottomObserver.observe($("#sentinel"));
}

function currentRows() {
  return select(combine(records.values()), {
    query: $("#query").value,
    userId: $("#account").value,
    media: $("#media").value,
    order: $("#order").value
  });
}

function renderCount() {
  const total = combine(records.values()).length;
  $("#count").textContent = total === rows.length ? `${total}件` : `${total}件中 ${rows.length}件`;
}

// 更新後の描き直しでは、読んでいた位置・表示済みの件数・開いている削除の確認を保つ。
function renderInPlace() {
  const count = shown;
  const opened = $(".confirm")?.closest(".post").dataset.id;
  const headerBottom = $("header").getBoundingClientRect().bottom;
  const anchor = scrollY > 0
    ? [...document.querySelectorAll(".post")].find((card) => card.getBoundingClientRect().bottom > headerBottom) : null;
  const top = anchor?.getBoundingClientRect().top;
  render();
  while (shown < Math.min(count, rows.length)) showMore();
  const find = (id) => $(`.post[data-id="${id}"]`);
  if (opened) find(opened)?.querySelector(".remove").click();
  const moved = anchor && find(anchor.dataset.id);
  if (moved) scrollBy(0, moved.getBoundingClientRect().top - top);
}

function render() {
  clearTimeout(searchTimer);
  rows = currentRows();
  shown = 0;
  $("#list").replaceChildren();
  renderCount();
  if (rows.length === 0 && !busy) {
    $("#list").append(el("p", "empty", records.size > 0 ? "該当するブックマークはありません。" : "まだ読み込んでいません。"));
  }
  showMore();
}

function renderAccounts() {
  const box = $("#account");
  const value = box.value;
  box.replaceChildren(new Option("全アカウント", ""), ...[...records.values()].map((record) =>
    new Option(`@${record.screenName}（${record.items.length}件）`, record.userId)));
  box.value = records.has(value) ? value : "";
}

// ---- 操作 ----

// 同時に動かすと保存した内容が食い違うため、別のタブも含めて1つずつ行う。
async function exclusive(action) {
  if (busy) return false;
  return navigator.locks.request("shirafuka-x-bookmarks", { ifAvailable: true }, async (lock) => {
    if (!lock) {
      setStatus("別のタブで処理中です。終わってから、もう一度お試しください。", { error: true });
      return false;
    }
    busy = true;
    document.querySelectorAll("header button").forEach((button) => { button.disabled = true; });
    try {
      records = new Map((await loadRecords()).map((record) => [record.userId, record]));
      return await action();
    } finally {
      busy = false;
      document.querySelectorAll("header button").forEach((button) => { button.disabled = false; });
    }
  });
}

async function save(record) {
  await saveRecord(record);
  records.set(record.userId, record);
}

function sync(full = false) {
  return exclusive(async () => {
    setStatus("Xのタブにつないでいます…");
    let tabId;
    let accounts;
    try {
      ({ tabId, accounts } = await connect());
    } catch (error) {
      setStatus(error.message, { error: true, openX: error.message === "Xのタブが開かれていません。" });
      return;
    }
    const failures = [];
    for (const account of accounts) {
      const saved = records.get(account.userId) ?? emptyRecord(account);
      const who = `@${account.screenName}`;
      setStatus(`${who} を読み込み中…`);
      try {
        await syncAccount({
          record: { ...saved, ...account },
          full,
          save: async (record) => {
            const first = shown === 0;
            await save(record);
            // 読んでいる途中の並び替えで画面が動かないよう、最初の1ページだけ先に見せる。
            if (first) render();
          },
          readPage: (cursor) => ask(tabId, { action: "page", userId: account.userId, cursor }),
          pause: () => new Promise((resolve) => { setTimeout(resolve, PAUSE_MS); }),
          progress: (count) => setStatus(`${who} を読み込み中… ${count}件`)
        });
      } catch (error) {
        failures.push(`${who}：${error.message}`);
        if (error instanceof TabError) break;
      }
    }
    if (failures.length > 0) {
      setStatus(`一部を読み込めませんでした。読めた分は保存しています。\n${failures.join("\n")}`, { error: true });
    } else {
      setStatus(`${new Date().toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" })} に更新しました。`);
    }
  }).finally(() => {
    renderAccounts();
    renderInPlace();
  });
}

function removeBookmark(tweetId, userId) {
  return exclusive(async () => {
    const who = nameOf(userId);
    setStatus(`${who} のブックマークから削除しています…`);
    let result;
    try {
      const { tabId } = await connect();
      result = await ask(tabId, { action: "delete", userId, screenName: records.get(userId)?.screenName, tweetId });
    } catch (error) {
      setStatus(error.message, { error: true, openX: error.message === "Xのタブが開かれていません。" });
      return false;
    }
    if (result.status !== "success") {
      const messages = {
        blocked: `削除を止めました。${result.reason}`,
        failed: `削除できませんでした。${result.reason}`
      };
      setStatus(messages[result.status] ?? "削除できたか確認できませんでした。「更新」または「全件を読み直す」で確かめてください。", { error: true });
      return false;
    }
    const record = records.get(userId);
    await save({ ...record, items: record.items.filter(({ id }) => id !== tweetId) });
    // 表示位置を保つため、対象の投稿だけを描き直す。
    const position = rows.findIndex(({ id }) => id === tweetId);
    const updated = currentRows().find(({ id }) => id === tweetId);
    const card = $(`.post[data-id="${tweetId}"]`);
    if (updated) {
      if (position >= 0) rows[position] = updated;
      card?.replaceWith(renderPost(updated));
    } else {
      if (position >= 0) {
        rows.splice(position, 1);
        if (position < shown) shown -= 1;
      }
      card?.remove();
    }
    renderCount();
    renderAccounts();
    setStatus(`${who} のブックマークから削除しました。`);
    return true;
  });
}

$("#sync").addEventListener("click", () => { void sync(); });
$("#sync-full").addEventListener("click", () => {
  $("#more").open = false;
  void sync(true);
});
$("#clear").addEventListener("click", () => {
  $("#more").open = false;
  if (!confirm("このブラウザに保存した一覧を消しますか？ Xのブックマークは消えません。")) return;
  void exclusive(async () => {
    await clearRecords();
    records = new Map();
    setStatus("保存した一覧を消しました。Xのブックマークはそのままです。");
  }).then(() => {
    renderAccounts();
    render();
  });
});
document.addEventListener("click", (event) => {
  if (!event.target.closest("#more")) $("#more").open = false;
});

let searchTimer = null;
$("#query").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(render, 150);
});
for (const id of ["#account", "#media", "#order"]) $(id).addEventListener("change", render);

records = new Map((await loadRecords()).map((record) => [record.userId, record]));
renderAccounts();
render();
void sync();
