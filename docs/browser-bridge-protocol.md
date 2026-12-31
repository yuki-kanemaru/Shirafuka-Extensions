# 中継プロトコル v1

ブラウザ入口は `127.0.0.1:52863`。管理・MCP入口は別リスナー `127.0.0.1:52864`。接続先は拡張の設定で `http://127.0.0.1:52863` または TLS の `https://<ホスト>.ts.net[:port]`。拡張の Origin があるブラウザ通信は管理側に入れない。以下の JSON キーは固定。すべての ID・トークンは不透明文字列。資格情報は通信本文かセッション用の `Authorization` ヘッダーにだけ置く。

## 拡張入口

- `POST /pair` JSON `{code}` → 200 JSON `{deviceId,token,label}`。コードは管理側で端末ラベルと想定する拡張IDを指定して発行する。交換エラーは 4xx `{error}`。Content-Type: application/json。
- `/mtg/start` `/mtg/chunk` `/mtg/heartbeat` `/mtg/stop`：MTG録音の受け口。端末の用途スコープ `mtg` とセッション専用の `uploadToken` で認証する。詳細は [mtg-listen.md](mtg-listen.md)。端末DBの `scopes` が未指定の端末は `bridge` だけを持ち、録音を開始できない。
- Origin（`chrome-extension://<ID>`）と Host（ループバックか、許可した `.ts.net`）を検査する。

## オーナー専用入口

`Authorization: Bearer <資格情報>` を要求する。`/admin/` と `/mcp` では異なる資格情報を使い、相互利用は拒否する。Origin が付くリクエストは拒否（Chrome等からの利用不可）。資格情報は relay 起動時にローカルの利用者向け設定から取得する。`POST /admin/pair` JSON `{label,extensionId,scopes?}`（返却 `{code,expiresAt}`）、`GET /admin/devices`（返却 `{devices:[{deviceId,label,extensionId,scopes?}]}`）、`PUT /admin/devices/<deviceId>/scopes`、`DELETE /admin/devices/<deviceId>`、`GET /admin/mtg/sessions`、`GET /admin/mtg/latest`。`POST /mcp` は Streamable HTTP / stateless。MCP は `mtg_latest` だけで管理機能は持たない。URL・ログにキー・コード・発話内容を書かない。端末ラベルは一意。
