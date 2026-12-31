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

  // ---- ブックマーク ----

  // 2026-12-31に確認した問い合わせ。Xの更新で使えなくなったら、読み込み済みのコードから読み直す。
  const BOOKMARK_QUERY = Object.freeze({
    id: "gEXXg-A9TdqhxeQfgam-DQ",
    flags: [
      "xclientsfeaturesappviewerisloggedinrelayprovider",
      "xclientsfeaturestweetcomponentssupplementaryframeenabledrelayprovider",
      "xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider",
      "replydownvoteenabledrelayprovider",
      "xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider",
      "xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider",
      "xclientsfeaturestranslationnoteautotranslationenabledrelayprovider",
      "brandpartnerlabelenabledrelayprovider",
      "brandpartnerreviewenabledrelayprovider",
      "xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider",
      "brandpartnertaggingenabledrelayprovider",
      "composerv2enabledrelayprovider",
      "xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider",
      "xclientsfeaturestweetsportspostcontextenabledrelayprovider",
      "timelineuserbioautotranslationrelayprovider"
    ].map((name) => `__relay_internal__pv__${name}`)
  });
  const BOOKMARK_DELETE_ID = "jTTS9lZmxUq-eYwmY8pHiA";

  function parseBookmarkQuery(source) {
    const match = /id:`([\w-]+)`,metadata:\{\},name:`BookmarkTimeline`,operationKind:`query`,text:null,providedVariables:\{([^}]*)\}/.exec(source);
    return match ? { id: match[1], flags: [...match[2].matchAll(/__relay_internal__pv__\w+/g)].map(([name]) => name) } : null;
  }

  function parseBookmarkDeleteId(source) {
    return /id:`([\w-]+)`,metadata:\{\},name:`BookmarkDelete`,operationKind:`mutation`/.exec(source)?.[1] ?? null;
  }

  function bookmarkPath(query, cursor = null) {
    const variables = { count: 100, ...(cursor ? { cursor } : {}) };
    // ログイン中かどうか以外は、翻訳や広告表示など、一覧に使わない項目の指定。
    for (const flag of query.flags) variables[flag] = flag.includes("viewerisloggedin");
    return `/graphql/${query.id}/BookmarkTimeline?${new URLSearchParams({ variables: JSON.stringify(variables) })}`;
  }

  const imageUrl = (value) => (/^https:\/\/pbs\.twimg\.com\//.test(value ?? "") ? String(value) : "");

  function postText(post) {
    const note = post.note_tweet?.note_tweet_results?.result;
    let text = String(note?.text ?? post.details?.full_text ?? "");
    for (const link of [...(post.url_entities ?? []), ...(note?.entity_set?.urls ?? [])]) {
      if (link?.url && link.display_url) text = text.replaceAll(link.url, link.display_url);
    }
    // 残った末尾の短縮URLは、画像や引用元を指すもの。
    return text.replace(/(?:\s*https:\/\/t\.co\/\w+)+\s*$/, "")
      .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
  }

  function postAuthor(post) {
    const user = post.core?.user_results?.result;
    const screenName = String(user?.core?.screen_name ?? "");
    return {
      name: String(user?.core?.name ?? screenName),
      screenName: /^\w+$/.test(screenName) ? screenName : "",
      avatarUrl: imageUrl(user?.avatar?.image_url),
      isProtected: user?.privacy?.protected === true
    };
  }

  function parseBookmark(entry) {
    const results = entry.content?.itemContent?.tweet_results;
    const post = results?.result?.tweet ?? results?.result;
    const id = String(results?.rest_id ?? post?.rest_id ?? /^tweet-(\d+)$/.exec(entry.entry_id)?.[1] ?? "");
    const sort = String(entry.sort_index ?? "");
    if (!/^\d+$/.test(id) || !/^\d+$/.test(sort)) return null;
    if (!post?.details) return { id, sort, unavailable: true };
    const quoted = post.quoted_tweet_results?.result;
    const quote = quoted?.tweet ?? quoted;
    const article = post.article?.article_results?.result;
    return {
      id,
      sort,
      postedAt: Number(post.details.created_at_ms) || null,
      text: postText(post),
      ...postAuthor(post),
      media: (post.media_entities2 ?? []).flatMap((media) => {
        const url = imageUrl(media?.media_url_https);
        return url ? [{ type: media.type === "photo" ? "photo" : "video", url }] : [];
      }),
      title: article?.title ? String(article.title) : null,
      quote: quote?.details ? { ...postAuthor(quote), text: postText(quote) } : null
    };
  }

  // 応答に入っている持ち主も返す。違うアカウントのものは呼び出し側で捨てる。
  function parseBookmarks(json) {
    const timeline = json?.data?.bookmark_timeline_v2?.timeline;
    if (!Array.isArray(timeline?.instructions)) return null;
    const entries = timeline.instructions.flatMap((instruction) => instruction?.entries ?? []);
    const bottom = entries.find((entry) => String(entry?.entry_id).startsWith("cursor-bottom"));
    return {
      ownerId: /^BookmarksByTime-(\d+)$/.exec(timeline.id ?? "")?.[1] ?? null,
      items: entries.filter((entry) => String(entry?.entry_id).startsWith("tweet-")).map(parseBookmark).filter(Boolean),
      cursor: bottom?.content?.value ? String(bottom.content.value) : null
    };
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
    parseRelationship,
    BOOKMARK_QUERY,
    BOOKMARK_DELETE_ID,
    parseBookmarkQuery,
    parseBookmarkDeleteId,
    bookmarkPath,
    parseBookmarks
  });
})();
