// ブックマークまとめのうち、画面・保存・通信に依存しない処理。

// 並び順の番号は桁の多い整数なので、文字列のまま比べる。
export function compareSort(a, b) {
  return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
}

// 番号の上位にブックマークした日時（ミリ秒）が入っている。
export function savedAt(sort) {
  return Number(BigInt(sort) >> 20n);
}

export function emptyRecord(account) {
  return { ...account, items: [], next: null, complete: false, syncedAt: null };
}

// 先頭から読んだ連続した範囲で、保存済みの同じ範囲を置き換える。Xで消されたものもここで消える。
export function mergeHead(items, fetched) {
  const ids = new Set(fetched.map(({ id }) => id));
  const lowest = fetched.reduce((low, { sort }) => (compareSort(sort, low) < 0 ? sort : low), fetched[0].sort);
  return [...fetched, ...items.filter(({ id, sort }) => !ids.has(id) && compareSort(sort, lowest) < 0)];
}

// 1アカウント分を読む。readPage(cursor) は { items, cursor } を返す。
// 初回は1ページごとに保存し、途中で止まっても続きから読める。2回目以降は、保存済みにつながるまで先頭から読む。
export async function syncAccount({ record, readPage, save, full = false, pause = async () => {}, progress = () => {} }) {
  async function walk(cursor, seen, onPage) {
    for (;;) {
      const page = await readPage(cursor);
      const items = page.items.filter(({ id }) => !seen.has(id) && seen.add(id));
      if (items.length === 0) return true;
      const last = !page.cursor || page.cursor === cursor;
      if (await onPage(items, last ? null : page.cursor)) return false;
      if (last) return true;
      cursor = page.cursor;
      await pause();
    }
  }

  let current = record;
  const commit = async (change) => {
    current = { ...current, ...change };
    await save(current);
  };

  if (full && current.items.length > 0) {
    const all = [];
    await walk(null, new Set(), (items) => {
      all.push(...items);
      progress(all.length);
    });
    await commit({ items: all, next: null, complete: true, syncedAt: Date.now() });
    return current;
  }

  if (current.items.length > 0) {
    // 保存済みにつながる前に止まると抜けができるため、つながってから保存する。
    const known = new Map(current.items.map(({ id, sort }) => [id, sort]));
    const fetched = [];
    const reachedEnd = await walk(null, new Set(), (items) => {
      fetched.push(...items);
      progress(fetched.length);
      return items.some(({ id, sort }) => known.get(id) === sort);
    });
    if (reachedEnd) {
      await commit({ items: fetched, next: null, complete: true, syncedAt: Date.now() });
      return current;
    }
    await commit({ items: mergeHead(current.items, fetched) });
  }

  if (!current.complete || current.items.length === 0) {
    const start = current.items.length > 0 ? current.next : null;
    await walk(start, new Set(current.items.map(({ id }) => id)), async (items, next) => {
      await commit({ items: [...current.items, ...items], next, complete: next === null });
      progress(current.items.length);
    });
  }
  await commit({ next: null, complete: true, syncedAt: Date.now() });
  return current;
}

// 全アカウント分を投稿ごとに1つへまとめる。
export function combine(records) {
  const posts = new Map();
  for (const record of records) {
    for (const item of record.items) {
      const owner = { userId: record.userId, sort: item.sort };
      const post = posts.get(item.id);
      if (!post) {
        posts.set(item.id, { ...item, owners: [owner] });
        continue;
      }
      post.owners.push(owner);
      // 一方のアカウントでしか見られない投稿は、見られるほうの内容を使う。
      if (post.unavailable && !item.unavailable) posts.set(item.id, { ...item, owners: post.owners });
    }
  }
  return [...posts.values()];
}

const normalize = (value) => String(value ?? "").normalize("NFKC").toLowerCase();

function haystack(post) {
  const { text, title, name, screenName, quote } = post;
  return normalize([text, title, name, `@${screenName}`, quote?.text, quote?.name, quote && `@${quote.screenName}`].filter(Boolean).join("\n"));
}

export function select(posts, { query = "", userId = "", media = "", order = "saved" } = {}) {
  const words = normalize(query).split(/\s+/).filter(Boolean);
  const sortOf = (post) => post.owners
    .filter((owner) => !userId || owner.userId === userId)
    .reduce((top, { sort }) => (compareSort(sort, top) > 0 ? sort : top), "0");
  const rows = posts.filter((post) => {
    if (userId && !post.owners.some((owner) => owner.userId === userId)) return false;
    if (media && !post.media?.some(({ type }) => media === "any" || type === media)) return false;
    if (words.length === 0) return true;
    const target = haystack(post);
    return words.every((word) => target.includes(word));
  }).map((post) => ({ post, sort: sortOf(post) }));
  const compare = {
    saved: (a, b) => compareSort(b.sort, a.sort),
    "saved-old": (a, b) => compareSort(a.sort, b.sort),
    posted: (a, b) => (b.post.postedAt ?? 0) - (a.post.postedAt ?? 0)
  }[order];
  return rows.sort(compare).map(({ post, sort }) => ({ ...post, savedAt: savedAt(sort) }));
}
