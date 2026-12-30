// Xの投稿アカウント選択のうち、DOMにもChrome APIにも依存しない判定処理。
// 隔離側だけで使う。Xの通信の解析は x-account-net.js（ページ側）に置く。
(() => {
  "use strict";

  // 投稿操作からこの時間を過ぎた送信は、選択先へ送らず止める。
  const INTENT_TTL_MS = 2 * 60 * 1000;
  // 期限切れの送信を「未選択」と取り違えないよう、記録自体はしばらく残す。
  const INTENT_KEEP_MS = 30 * 60 * 1000;

  const REASON = Object.freeze({
    UNMATCHED: "投稿の内容を投稿欄と照合できませんでした。",
    EXPIRED: "投稿操作から時間が経ちすぎています。もう一度投稿してください。",
    ALREADY_SENT: "同じ投稿の再送を止めました。投稿済みでないか確認してから、もう一度投稿してください。"
  });

  function normalizeText(value) {
    return String(value ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();
  }

  // 本文の先頭にある「/名前」だけを選択操作とみなす。カーソルより後ろは本文として残す。
  function parseSlash(value, caret) {
    const match = /^[/／]([^\s/／]*)$/u.exec(String(value ?? "").slice(0, caret));
    return match ? { query: match[1], length: caret } : null;
  }

  function filterAccounts(accounts, query) {
    const needle = String(query ?? "").normalize("NFKC").replace(/^@/, "").toLowerCase();
    if (!needle) return [...accounts];
    const rank = (account) => {
      const id = account.screenName.toLowerCase();
      const name = account.name.normalize("NFKC").toLowerCase();
      if (id.startsWith(needle)) return 0;
      if (name.startsWith(needle)) return 1;
      return id.includes(needle) || name.includes(needle) ? 2 : -1;
    };
    return accounts
      .map((account, index) => ({ account, index, rank: rank(account) }))
      .filter((entry) => entry.rank >= 0)
      .sort((a, b) => a.rank - b.rank || a.index - b.index)
      .map((entry) => entry.account);
  }

  function currentUserId(cookie) {
    const raw = /(?:^|;\s*)twid=([^;]*)/.exec(String(cookie ?? ""))?.[1];
    if (!raw) return null;
    try {
      return /u=(\d+)/.exec(decodeURIComponent(raw))?.[1] ?? null;
    } catch {
      return null;
    }
  }

  // 投稿操作の記録。「どの投稿欄で、何を、誰として投稿しようとしたか」を送信時に照合する。
  function createLedger(now = () => Date.now()) {
    let intents = [];
    let sequence = 0;

    function record({ scope, texts, userId = null }) {
      const time = now();
      intents = intents.filter((intent) => time - intent.time < INTENT_KEEP_MS);
      const intent = { id: ++sequence, scope, userId, time, remaining: texts.map(normalizeText), sent: [] };
      intents.push(intent);
      return intent;
    }

    // live は画面に残っている投稿欄のうち、アカウントを選択中のもの。
    function decide(rawText, live = []) {
      const text = rawText === null ? null : normalizeText(rawText);
      const time = now();
      const block = (reason, intent) => ({ action: "block", reason, userId: intent?.userId ?? null });

      if (text !== null) {
        for (const intent of [...intents].reverse()) {
          const index = intent.remaining.indexOf(text);
          const alreadySent = index < 0 && intent.sent.includes(text);
          if (index < 0 && !alreadySent) continue;
          if (intent.userId === null) return { action: "pass" };
          if (alreadySent) return block(REASON.ALREADY_SENT, intent);
          if (time - intent.time >= INTENT_TTL_MS) return block(REASON.EXPIRED, intent);
          intent.sent.push(...intent.remaining.splice(index, 1));
          return { action: "send", userId: intent.userId, intentId: intent.id };
        }

        const match = live.find((entry) => entry.texts.map(normalizeText).includes(text));
        if (match) {
          const intent = record(match);
          intent.sent.push(...intent.remaining.splice(intent.remaining.indexOf(text), 1));
          return { action: "send", userId: intent.userId, intentId: intent.id };
        }
      }

      const pending = intents.some((intent) =>
        intent.userId !== null && intent.remaining.length > 0 && time - intent.time < INTENT_TTL_MS);
      return pending || live.length > 0 ? block(REASON.UNMATCHED) : { action: "pass" };
    }

    // 送信前に止めた投稿は、同じ操作の再試行で送れるように戻す。
    function release(intentId, rawText) {
      const intent = intents.find((entry) => entry.id === intentId);
      const index = intent?.sent.indexOf(normalizeText(rawText)) ?? -1;
      if (index >= 0) intent.remaining.push(...intent.sent.splice(index, 1));
    }

    // 成功を記録し、投稿操作がすべて終わったときだけ、その投稿欄（scope）を返す。
    function succeed(intentId) {
      const intent = intents.find((entry) => entry.id === intentId);
      if (!intent || intent.remaining.some((text) => text !== "")) return null;
      intents = intents.filter((entry) => entry.scope !== intent.scope || entry.id > intent.id);
      return intent.scope;
    }

    return Object.freeze({ record, decide, release, succeed, clear() { intents = []; } });
  }

  globalThis.ShirafukaXAccountCore = Object.freeze({
    INTENT_TTL_MS,
    REASON,
    normalizeText,
    parseSlash,
    filterAccounts,
    currentUserId,
    createLedger
  });
})();
