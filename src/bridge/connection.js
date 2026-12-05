export const DEFAULT_ENDPOINT = "http://127.0.0.1:52863";
export const MAX_MESSAGE_BYTES = 64 * 1024;
export class BridgeError extends Error {}

export function getEndpoint(input) {
  if (typeof input !== "string" || input.length > 512) throw new BridgeError("接続先URLが無効です。");
  const source = input.trim();
  // 入口のオリジンだけを受理し、ユーザー情報・パス・クエリー・フラグメントを許さない。
  const local = /^http:\/\/127\.0\.0\.1:52863\/?$/.test(source);
  const tailnet = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+ts\.net(?::[0-9]{1,5})?\/?$/i.test(source);
  if (!local && !tailnet) throw new BridgeError("ローカルの既定URLか、HTTPSの .ts.net 接続先を指定してください。");
  let url;
  try { url = new URL(source); } catch { throw new BridgeError("接続先URLが無効です。"); }
  if (url.port === "0") throw new BridgeError("接続先のポートが無効です。");
  return {
    origin: url.origin,
    permission: `${url.protocol}//${url.hostname}/*`,
    socketUrl: `${local ? "ws:" : "wss:"}//${url.host}/bridge`
  };
}

// 既存の中継でも使える到達確認。ペアリングは実行せず、鍵やコードを送らない。
export async function relayReachable(endpoint, fetcher = fetch) {
  try {
    const response = await fetcher(`${endpoint.origin}/pair`, {
      method: "HEAD", credentials: "omit", cache: "no-store", redirect: "error",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(2500)
    });
    return response.status === 403 || response.status === 405;
  } catch {
    return false;
  }
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isBoundedString(value, length) {
  return typeof value === "string" && value.length > 0 && value.length <= length;
}

export async function exchangePairing(endpoint, code, signal) {
  const response = await fetch(`${endpoint.origin}/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal
  });
  if (!response.ok || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    throw new BridgeError("ペアリングできませんでした。コードと接続先を確認してください。");
  }
  const reader = response.body?.getReader();
  if (!reader) throw new BridgeError("ペアリング応答がありません。");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let json = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_MESSAGE_BYTES) throw new BridgeError("応答上限");
      json += decoder.decode(value, { stream: true });
    }
    const data = JSON.parse(json + decoder.decode());
    if (!isRecord(data) || !isBoundedString(data.deviceId, 256) || !isBoundedString(data.token, 4096) || !isBoundedString(data.label, 200)) {
      throw new BridgeError("応答形式");
    }
    return { origin: endpoint.origin, deviceId: data.deviceId, token: data.token, label: data.label };
  } catch {
    throw new BridgeError("ペアリング応答を確認できませんでした。");
  } finally {
    await reader.cancel().catch(() => {});
  }
}
