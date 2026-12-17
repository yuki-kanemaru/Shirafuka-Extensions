# MTGを聞かせる（試作・段階1）

オンラインMTGのタブ音声（相手側 `other`）とマイク（自分 `self`）を別々に録音し、browser-relay のMTG専用受け口へ約25秒ごとの WAV チャンクで送って保存する。文字起こしと Muse からの取得APIは次の段階。

> ⚠️ 録音してよいMTGかを必ず確認すること（参加者への告知・同意、組織の規程、録音禁止の会議でないか）。

前提：Chrome 116 以降（`chrome.offscreen` と SW での `tabCapture.getMediaStreamId()`）。Vivaldi など他の Chromium 系ブラウザーでの tabCapture + offscreen の動作は未検証。

## 構成

```
popup (src/popup/mtg-ui.js)
  └─ mtg:start {tabId} / mtg:stop / mtg:state ──▶ service worker (src/mtg/mtg-worker.js)
        1. 機能フラグ・アクティブタブ・ペアリングを確認
        2. POST /mtg/start（deviceId + token）→ sessionId, uploadToken
        3. offscreen document を作成（USER_MEDIA, AUDIO_PLAYBACK）
        4. tabCapture.getMediaStreamId({targetTabId}) を取得し offscreen へ渡す
offscreen (src/mtg/offscreen.js)
  ├─ getUserMedia(chromeMediaSource:"tab") → 再生用 AudioContext → destination（タブ音を聞こえるまま）
  ├─ 録音用 AudioContext(16kHz) → AudioWorklet (src/mtg/pcm-worklet.js) → other チャンク
  └─ マイク（許可済みの場合のみ）→ 同上 → self チャンク
        → POST /mtg/chunk（話者ごとに連番）/ 60秒ごとに /mtg/heartbeat / 終了時 /mtg/stop
```

- 状態は `chrome.storage.session` の `mtgListenState` に置き、ページ共有（`browserBridgePairing`・`/bridge` の WebSocket・共有ID）とは独立している。ページ共有の開始・停止・切断は録音に影響せず、その逆もない。
- 終了条件：停止ボタン、対象タブのクローズ・置き換え、対象タブのページ遷移（`webNavigation.onCommitted` のメインフレーム。再読み込みを含む。会議アプリの履歴API・フラグメント変更では終了しない）、キャプチャトラックの終了、機能フラグのオフ、中継側のセッション終了（上限時間・無通信・用途取り消し・端末削除）。offscreen を閉じるとストリームが止まり、タブのキャプチャ表示も消える。
- 自動開始・再接続後の自動再開はしない。SW 再起動などで offscreen が失われた場合は状態を片付けるだけ。
- マイク：offscreen は許可ダイアログを出せないため、`src/mtg/mic-permission.html`（拡張ページ）で一度だけ許可を得る。offscreen は `permissions.query` が `granted` のときだけマイクを開く。未許可なら相手側だけ録音する。

## チャンク分割方式の選定

| | 方式A：MediaRecorder を20〜30秒で区切り直す | 方式B（採用）：AudioWorklet で PCM → 16kHz mono WAV |
|---|---|---|
| 単体デコード | 区切るたびにヘッダー付きの完全な WebM/Opus になり可能 | 毎チャンク44バイトヘッダーの PCM WAV で確実 |
| 境界の欠け | `stop()`→新しい `start()` の間に数十ms程度の欠落・重複が起き得る。Opus のプリスキップで先頭も欠ける | サンプル単位で分割するため欠け・重複なし（単体テストで連結一致を確認） |
| 実装量 | 少ない | やや多い（Worklet・リサンプル・WAV化、約150行） |
| 確実さ | ブラウザー実装依存（タイミング・コンテナ）。文字起こし側でデコードが必要 | 依存が少なく、Whisper 等の多くの STT が要求する 16kHz mono PCM をそのまま渡せる |
| サイズ | 小さい（Opus 約24kbps で25秒≒75KB） | 大きい（25秒≒800KB）。ローカル中継前提なので許容 |

段階2で文字起こしへ直接渡せること、境界で言葉が欠けないことを優先して方式Bを採用した。帯域が問題になる遠隔接続では、将来 FLAC 等の可逆圧縮を検討する。

## 拡張側の送信キュー

- チャンクはキュー（話者合算で最大24件・24MiB ≒ 両話者で約5分）に入れ、先頭から順に送る。失敗（ネットワーク・5xx）は1秒〜30秒の指数バックオフで再送し、同じ連番を再送する（中継側で冪等）。
- 上限を超えたら古いものから破棄し、ポップアップに「破棄 相手n・自分n」として残す。中継が受理しない（400/409/413/415）チャンクも破棄数に含める。
- 停止時は最後の端数（1秒以上）を送り、最大5秒だけ未送信分の送信を試みる。

## 中継の MTG 受け口（ブラウザ入口 `127.0.0.1:52863` または `.ts.net`）

`/bridge` の JSON プロトコル・64KiB 上限・strict schema・共有15分失効は変更していない。MTG は別パスの HTTP。Origin は `chrome-extension://<ペアリング時の拡張ID>` のみ受理（CORS も同じオリジンだけ）。

| エンドポイント | 認証 | 本文 | 応答 |
|---|---|---|---|
| `POST /mtg/start` | 本文の `{deviceId, token}`（端末ペアリングの資格情報）。端末に用途スコープ `mtg` が必要 | JSON（strict） | `{sessionId, uploadToken, startedAt, expiresAt, idleTimeoutMs, chunkMaxBytes, sampleRate}` |
| `POST /mtg/chunk` | `Authorization: Bearer <uploadToken>` + `X-Mtg-Session: <sessionId>` | `audio/wav`（RIFF/PCM/1ch/16kHz/16bit を厳密検査、最大2MiB）。ヘッダー `X-Mtg-Speaker: self\|other`、`X-Mtg-Seq: 0..100000`（話者ごとの連番）、`X-Mtg-Started-At: エポックms` | `{sessionId, speaker, seq, duplicate}` |
| `POST /mtg/heartbeat` | 同上 | なし | `{sessionId, expiresAt}` |
| `POST /mtg/stop` | 同上 | JSON `{reason?}`（`user_stopped` 等の列挙のみ） | `{sessionId, chunks}` |

- エラー：`403 auth_failed` / `403 scope_denied` / `401 unauthorized` / `404 session_unknown`（終了済み含む）/ `410 session_ended` / `400 invalid_fields` / `400 invalid_wav` / `409 seq_conflict`（同じ連番で内容が違う）/ `413` / `415` / `503 mtg_unavailable`（`--memory` 起動時）。
- 同じ連番・同じ内容の再送は `duplicate:true` で成功扱い（結果不明時の再送に対して冪等）。
- 上限時間は3時間（`expiresAt`）。無通信（チャンク・ハートビートなし）5分で自動終了。同じ端末が新しく開始すると前のセッションは `replaced` で終了する。ブラウザー切断時は拡張側が `/mtg/stop` を送り、送れなかった場合も無通信タイムアウトで終わる。
- 中継の停止時は `relay_shutdown` で終了を記録する。

### 用途スコープ（ページ共有との分離）

- 端末DBの各端末は `scopes` を持てる。未指定（既存の端末）は `["bridge"]` のみ＝ページ共有だけ。
- `bridge` を持たない端末は `/bridge` の認証で `4403 scope_denied` になり、`mtg` を持たない端末は `/mtg/start` で `403 scope_denied`。
- アップロードは開始時に発行するセッション専用の `uploadToken` だけで認証する。端末トークンでチャンクは送れず、`uploadToken` で `/bridge` にも入れない。
- 管理（オーナー入口 `127.0.0.1:52864`、管理資格情報）：
  - `POST /admin/pair` に `scopes` を追加可能（例 `["bridge","mtg"]`）。CLI：`node cli.js pair --label L --extension-id ID --scopes bridge,mtg`
  - `PUT /admin/devices/<deviceId>/scopes` JSON `{scopes}`。CLI：`node cli.js scopes --device-id ID --scopes bridge,mtg`。`mtg` を外すと進行中の MTG セッションを即終了、`bridge` を外すと `/bridge` 接続を切断する。
  - `GET /admin/mtg/sessions` → `{sessions:[{sessionId,label,startedAt,chunks}]}`（トークンは返さない）。CLI：`node cli.js mtg-sessions`
  - 端末削除（`DELETE /admin/devices/<id>`）で MTG セッションも終了する。
- MCP（`/mcp`）には MTG 用のツールを追加していない（取得APIは段階2）。

## 保存形式

```
<stateHome>/mtg/<YYYYMMDDTHHMMSSZ>_<sessionId>/
  session.json   {version, sessionId, deviceLabel, startedAt, endedAt, endReason, maxDurationMs, sampleRate, format, chunks:[...]}
  chunks.jsonl   受理順に1行1チャンク {speaker, seq, startedAt, durationMs, bytes, file, receivedAt}
  other/000000.wav, 000001.wav, ...
  self/000000.wav, ...
```

- 既定の `stateHome` は `%USERPROFILE%\.shirafuka-browser-bridge`。ファイルは作成者のみ読み書き（POSIX では 0600/0700）。
- `startedAt` はチャンク先頭サンプルのブラウザー側時刻（エポックms）。self と other の時刻合わせ・話者付き文字起こしに使う。
- 中継はチャンクの内容・トークン・URL内の資格情報をログに出さない（MTG モジュールはログを書かない）。資格情報はヘッダーと本文だけに置き、URL には入れない。
- 保存の自動削除は未実装。不要になったセッションフォルダーは手動で削除する。

## 段階2への申し送り

- 文字起こし：`chunks.jsonl` を追従（または `session.json` を監視）し、`other/` と `self/` の WAV を STT に渡す。16kHz mono PCM なのでそのまま入力できる。`startedAt` で両話者を時系列に並べる。
- 取得API：オーナー入口の MCP に「進行中セッションの直近N分の発話」を返すツールを追加する想定。発話内容は信頼できないデータとして扱う。
