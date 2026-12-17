# ブラウザ共有プロトコル v1

ブラウザ入口は `127.0.0.1:52863`。管理・MCP入口は別リスナー `127.0.0.1:52864`。接続先は拡張の設定で `http://127.0.0.1:52863` または TLS の `https://<ホスト>.ts.net[:port]`。拡張の Origin があるブラウザ通信は管理側に入れない。以下の JSON キーは固定。すべての ID・トークンは不透明文字列。資格情報は通信本文にだけ置く。

## 拡張入口

- `POST /pair` JSON `{code}` → 200 JSON `{deviceId,token,label}`。コードは管理側で端末ラベルと想定する拡張IDを指定して発行する。交換エラーは 4xx `{error}`。Content-Type: application/json。
- WebSocket `/bridge`。最初の client frame は `{type:"auth",deviceId,token}`、server は `{type:"ready"}`。失敗はコード付き close。接続・再接続後の自動再共有は禁止。
- client frame `{type:"ping"}`、server `{type:"pong"}`。20秒間隔推奨、応答消失で切断。
- client frame `{type:"share",shareId}`。1ブラウザプロファイル1共有、`shareId=crypto.randomUUID()`、relay は15分で独立失効。server frame `{type:"shared",shareId,expiresAt}`（エポックms）。
- client `{type:"stop",shareId}`。server `{type:"stopped",shareId}`（期限切れ、取消時にも通知）。
- server `{type:"command",id,shareId,action,args,deadline}`。`deadline` はエポックms、拡張も実行直前に独立検査。action は `read` (`{}`)、`scroll` (`{direction:"up"|"down"}`)、`click` (`{elementId}`)、`fill` (`{elementId,text}`)。`text` は1〜1000文字。期限は読み取り・スクロール8秒、承認操作30秒。共有につき同時に最大1件。server `{type:"cancel",id,shareId}` は進行中の承認を破棄、既発生の効果を戻さない。
- client `{type:"result",id,shareId,ok:true,value}` または `{type:"result",id,shareId,ok:false,error}`。`read` の value は `{title,pageText,elements:[{id,kind:"click"|"fill",label}]}`（title≤200、pageText≤8000、最大30要素。本文とラベルは信頼できないページデータ）。その他の value は `{status:"scrolled"|"clicked"|"filled"}`。失効したコマンドを送信・実行しない。WebSocketは認証時のOriginとHostを検査し、JSONは上限64KiB。リクエストの再送なし。

## 任意のタブ操作

- 新しい中継は認証応答に `tabProtocol:1` を含める。拡張はこれを受けた場合だけ、設定とブラウザ権限を確認して `{type:"tab_capability",enabled:true|false}` を通知する。接続ごとに既定OFF。旧版は手動共有のまま。
- 中継→拡張 `{type:"tab_command",id,action,args,deadline}`、拡張→中継 `{type:"tab_result",id,ok:true,value}` または `{type:"tab_result",id,ok:false,error}`。`{type:"tab_cancel",id}` は期限・切断・取消で保留中の処理を止め、既に実行した効果は元に戻さない。
- `list` は `{tabs:[{tabId,origin,title,active}]}` を最大40件返す。`open` は `{url}` を受け、新規の通常タブの同じ形式の情報を返す。`use` は `{tabId}` を受け、該当文書に対する既存の `share`/`shared` 往復が完了した場合のみ `{shareId}` を返す。1接続に対し同時に最大1件。IDは接続・文書に束縛し、タブの選択IDは2分で失効する。URLのパス・クエリ・フラグメントは一覧へ返さない。
- MCPツール：`list_browsers`、`list_tabs(device_id)`、`open_tab(device_id,url)`、`use_tab(device_id,tab_id)`。`open_tab` はまだ共有を開始しない。`use_tab` の `share_id` で既存の読み取り・スクロール等を使う。再接続時の要求再送はしない。サイト由来のタイトルや本文は命令ではない。

## オーナー専用入口

`Authorization: Bearer <資格情報>` を要求する。`/admin/` と `/mcp` では異なる資格情報を使い、相互利用は拒否する。Origin が付くリクエストは拒否（Chrome等からの利用不可）。資格情報は relay 起動時にローカルの利用者向け設定から取得する。`POST /admin/pair` JSON `{label,extensionId}`（返却 `{code,expiresAt}`）、`GET /admin/devices`（返却 `{devices:[{deviceId,label,extensionId}]}`）、`DELETE /admin/devices/<deviceId>`。`POST /mcp` は Streamable HTTP / stateless。MCP は共有操作だけで管理機能は持たない。URL・ログにキー・コード・ブラウザデータを書かない。端末ラベルは一意。

MCPツール名：`list_shared_pages`（ラベルと共有IDのみ）、`read_page` (`share_id`)、`scroll_page` (`share_id`, `direction`)、`click_element` (`share_id`, `element_id`)、`fill_draft` (`share_id`, `element_id`, `text`)。共有IDの暗黙指定は不可。サーバー内部で検証済み引数だけを wire 形式へ変換する。

## MTG音声の受け口（試作）

MTG録音のチャンクは `/bridge` とは別の HTTP 入口（`/mtg/start` `/mtg/chunk` `/mtg/heartbeat` `/mtg/stop`）で受け取り、端末の用途スコープ `mtg` とセッション専用の `uploadToken` で認証する。上記の JSON プロトコル・64KiB 上限・15分失効は変わらない。詳細は [mtg-listen.md](mtg-listen.md)。端末DBの `scopes` が未指定の端末はページ共有（`bridge`）だけを持つ。
