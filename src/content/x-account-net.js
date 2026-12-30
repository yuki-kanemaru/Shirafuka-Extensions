// Xの通信の解析。ページ側（MAIN world）で x-account-page.js より先に読み込む。
// 同じファイルを両方の世界へ登録すると片方でしか実行されないため、x-account-core.js とは分ける。
(() => {
  "use strict";

  const MULTI_USER_HEADER = "x-web-auth-multi-user-id";
  const API_HOSTS = new Set(["x.com", "api.x.com"]);
  const POST_OPERATIONS = new Set(["CreateTweet", "CreateNoteTweet", "createTweetNoteTweetMutation"]);

  function parseAccounts(json) {
    if (!Array.isArray(json?.users)) return null;
    return json.users.flatMap((user) => {
      const userId = String(user?.user_id ?? "");
      const screenName = String(user?.screen_name ?? "");
      if (!/^\d+$/.test(userId) || !/^\w+$/.test(screenName)) return [];
      const avatarUrl = String(user.avatar_image_url ?? "");
      return [{
        userId,
        screenName,
        name: String(user.name ?? screenName),
        avatarUrl: /^https:\/\/(?:pbs|abs)\.twimg\.com\//.test(avatarUrl) ? avatarUrl : ""
      }];
    });
  }

  function toUrl(value) {
    try {
      return new URL(value, "https://x.com");
    } catch {
      return null;
    }
  }

  function graphqlOperation(value) {
    const url = toUrl(value);
    if (!url || !API_HOSTS.has(url.hostname)) return null;
    return /^\/(?:i\/api\/)?graphql\/[^/]+\/([^/]+)$/.exec(url.pathname)?.[1] ?? null;
  }

  function isMediaInit(value) {
    const url = toUrl(value);
    return Boolean(url && url.hostname === "upload.x.com" &&
      /^\/i\/media\/upload2?\.json$/.test(url.pathname) && url.searchParams.get("command") === "INIT");
  }

  function mediaIds(variables) {
    const entities = variables?.media?.media_entities;
    if (Array.isArray(entities)) return entities.map((entity) => String(entity?.media_id ?? ""));
    // 形式を読み取れない添付は、持ち主を確認できないものとして呼び出し側で止める。
    return variables?.media ? [""] : [];
  }

  function unsupportedReason(operation, variables) {
    if (!POST_OPERATIONS.has(operation)) return "予約投稿など、この種類の投稿には対応していません。";
    if (variables.card_uri) return "投票には対応していません。";
    if (variables.edit_options?.previous_tweet_id) return "投稿の編集には対応していません。";
    if (variables.semantic_annotation_ids?.length) return "コミュニティへの投稿には対応していません。";
    return null;
  }

  // GraphQLの送信が投稿かどうかを調べる。投稿でなければnull。
  // 本文を読み取れない投稿は text: null とし、選択中なら呼び出し側で止める。
  function inspectPost(url, body) {
    const operation = graphqlOperation(url);
    if (!operation) return null;
    const known = POST_OPERATIONS.has(operation);
    if (typeof body !== "string") return known ? { text: null, media: [], unsupported: null } : null;
    if (!known && !/"(?:tweet_text|post_tweet_request)"/.test(body)) return null;
    try {
      const variables = JSON.parse(body).variables;
      if (!variables || typeof variables !== "object") throw new Error("variables");
      const text = variables.tweet_text ?? variables.post_tweet_request?.status ?? "";
      return {
        text: String(text),
        media: mediaIds(variables),
        unsupported: unsupportedReason(operation, variables)
      };
    } catch {
      return { text: null, media: [], unsupported: null };
    }
  }

  // Xのコードから、ログイン中のユーザー自身を返す問い合わせ（Viewer）のパスを組み立てる。
  function parseViewerPath(source) {
    const match = /queryId:"([\w-]+)",operationName:"Viewer",operationType:"query",metadata:\{featureSwitches:\[([^\]]*)\],fieldToggles:\[([^\]]*)\]/.exec(source);
    if (!match) return null;
    const flags = (list, value) => JSON.stringify(Object.fromEntries(
      [...list.matchAll(/"([^"]+)"/g)].map(([, name]) => [name, value])));
    const query = new URLSearchParams({
      variables: JSON.stringify({ withCommunitiesMemberships: false }),
      features: flags(match[2], true),
      fieldToggles: flags(match[3], false)
    });
    return `/graphql/${match[1]}/Viewer?${query}`;
  }

  function viewerUserId(json) {
    const id = json?.data?.viewer?.user_results?.result?.rest_id;
    return id ? String(id) : null;
  }

  // 投稿の応答から結果を読む。投稿IDを確認できたときだけ成功とする。
  function parsePostResult(json) {
    const data = json?.data ?? {};
    const container = data.create_tweet ?? data.notetweet_create ?? {};
    const outer = container.tweet_results?.result;
    const tweet = outer?.tweet ?? outer;
    // 新しいUIの応答では、IDがresultの外側にある。
    const tweetId = tweet?.rest_id ?? container.tweet_results?.rest_id;
    if (tweetId) {
      const author = tweet?.core?.user_results;
      const authorId = author?.result?.rest_id ?? author?.rest_id;
      return {
        status: "success",
        tweetId: String(tweetId),
        authorId: authorId ? String(authorId) : null
      };
    }
    const message = json?.errors?.[0]?.message;
    if (message) return { status: "failed", message: String(message) };
    return { status: "unknown" };
  }

  // 指定した2人の関係を読む。想定と違う相手の応答は使わない。
  function parseRelationship(json, sourceId, targetId) {
    const source = json?.relationship?.source;
    const target = json?.relationship?.target;
    if (String(source?.id_str ?? "") !== sourceId || String(target?.id_str ?? "") !== targetId) return null;
    if (source.blocking === true) return "blocking";
    if (source.blocked_by === true) return "blocked";
    if (source.following === true) return "following";
    if (source.following_requested === true) return "requested";
    return source.following === false ? "none" : null;
  }

  // source_idを指定せずに取得した関係から、Xが誰として扱ったかを読む。
  function actingUserId(json) {
    const id = json?.relationship?.source?.id_str;
    return id ? String(id) : null;
  }

  // 新しいUIのプロフィールには相手のIDがないため、ユーザー名から得る。
  function targetUserId(json, screenName) {
    const target = json?.relationship?.target;
    if (String(target?.screen_name ?? "").toLowerCase() !== String(screenName).toLowerCase()) return null;
    return /^\d+$/.test(target.id_str ?? "") ? target.id_str : null;
  }

  globalThis.ShirafukaXAccountNet = Object.freeze({
    MULTI_USER_HEADER,
    parseAccounts,
    graphqlOperation,
    isMediaInit,
    inspectPost,
    parseViewerPath,
    viewerUserId,
    actingUserId,
    targetUserId,
    parsePostResult,
    parseRelationship
  });
})();
