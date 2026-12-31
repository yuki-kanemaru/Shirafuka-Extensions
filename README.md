# Shirafuka Extensions

自作のChrome拡張機能を1つにまとめた、自分用の拡張機能です。

- **カレンダープリセット** — Googleカレンダーの表示カレンダーを、名前を付けた組み合わせで一発切り替え
- **BookWalker 一括チェック** — 作品一覧ページで「全てチェック」ボタンを押すと、購入対象をまとめて選択
- **Ctrl+Enterで送信** — ChatGPT・Claude・Gemini・Google Chat・Muse で、Enterは改行、Ctrl+Enter（Macは⌘+Enter）で送信
- **pixivの外部リンクを直接開く** — 「pixivから別のサイトにジャンプしようとしています」の確認ページ（`jump.php`）を飛ばして、リンク先へそのまま移動
- **とあるサイトの広告を消してるよ！** — 詳細は割愛
- **横読みビューア** — 作品ページ右下の「📖 横読みで読む」ボタンで、縦スクロールのページをBOOK☆WALKER風の横めくりビューアで開く
- **Xの投稿アカウント選択** — 投稿欄の先頭で `/` を打つかアイコンを押すと、アカウントを切り替えずに投稿先を選べる
- **Xの別アカウントフォロー** — プロフィールのフォローボタン横の「⌄」から、アカウントを切り替えずに別アカウントでフォロー・解除できる
- **Xのブックマークまとめ** — 追加済みの全アカウントのブックマークを、1つのページで検索・閲覧・削除できる

上記7機能はポップアップのスイッチで個別に無効化できます。

- **DSHブラウザ共有** — 明示的に共有したページをDSHから読み取り・スクロール。Tailscaleでつながった端末のブラウザも、名前を指定して切り替えられます。利用には[中継とDSH用バンドルの導入](docs/browser-bridge-setup.md)が必要です。

## インストール

1. `chrome://extensions/`（Vivaldiは `vivaldi://extensions/`）を開く
2. 「デベロッパーモード」をオンにする
3. 「パッケージ化されていない拡張機能を読み込む」を押す
4. このフォルダ（`manifest.json` がある場所）を選ぶ

読み込み後は同じ場所へ置いたままにしてください。移動すると読み込み直しが必要です。

> **以前の拡張機能を無効化してください。** `google-calendar-preset-switcher` と `BookWalker-All-Checking` を同時に有効にすると、同じボタンや欄が二重に表示され、設定の取り合いになります。

## 使い方

### カレンダープリセット

1. Googleカレンダーを開き、左サイドバーの「カレンダー リスト」の下に出る **Calendar Presets** 欄を使う
2. 表示したいカレンダーだけをオンにした状態で、ポップアップの「現在の表示状態を保存」に名前を付けて保存
3. 以後はプリセット欄の行をクリックするだけで切り替わる（`All` / `None` も常に表示）
4. ポップアップからも同じ操作ができ、`予約ページ欄を表示` で予約ページの欄を隠せる

プリセットは `chrome.storage.sync` に保存されるため、同じGoogleアカウントのChrome間で共有されます。以前の Preset 拡張と同じキー（`presets` / `showBookingPages`）を使うので、**保存済みのプリセットはそのまま引き継がれます**。

### BookWalker 一括チェック

1. BookWalkerの作品一覧ページ（`https://bookwalker.jp/series/*/list/*`）を開く
2. 「シリーズ予約購入」の左隣に出る「全てチェック」ボタンを押す
3. 100ms間隔で順にチェックが付く

ページを開いただけでは何も選択されません（誤操作防止）。

### Ctrl+Enterで送信

対象は ChatGPT（`chatgpt.com` / `chat.openai.com`）、Claude（`claude.ai`）、Gemini（`gemini.google.com`）、Google Chat（`chat.google.com` と Gmail内の `/chat`）です。

1. 対象サイトの入力欄で文章を書く
2. **Enter は改行**、**Ctrl+Enter（Macは⌘+Enter）で送信**
3. Shift+Enter は従来どおり改行、IME変換中のEnterは変換確定のまま
4. メンション候補などの入力補完が開いている間は、Enterは候補の決定を優先します

Google Chatでは、入力欄の近くで通常の送信ボタンを1つだけ特定できた場合に送信します。予約送信メニューは開きません。ほかの対応サイトでは、送信を次の順で試します。

1. サイトごとに登録した送信ボタンのセレクタをクリック
2. 入力欄を含むフォームの送信ボタン、または入力欄の近くにある `aria-label` が「送信」「Send」「メッセージを送信」「プロンプトを送信」のボタンをクリック
3. それでも見つからなければ、サイト本来のEnter処理を合成イベントで呼び出す

> 送信ボタンを押す方式のため、サイトが入力内容をまだ受け取っていない瞬間（変換直後など）にCtrl+Enterを押すと、何も起きないことがあります。その場合はもう一度押してください。

### Xの投稿アカウント選択

Xのアカウントメニューに追加済みのアカウントから、投稿ごとに投稿先を選べます。通常の投稿・返信・引用が対象です。

1. 投稿欄の先頭で `/`（全角 `／` も可）を打つか、投稿欄の左にある自分のアイコンを押す
2. `/名前` で絞り込み、↑↓で移動、Enter / Tabで決定、Escで閉じる
3. アイコンが選んだアカウントに替わり、青い枠が付いた状態で投稿する。成功すると選択は解除される（アイコンに重ねると出る × でも解除できる）

- 画像・動画は、**投稿先を選んだ後に**付けてください。
- 選択先や投稿内容を確認できない場合は、送信を止めて理由を表示します。自動での再送はしません。
- 予約投稿・投票・編集・コミュニティへの投稿には対応していません。
- Xの非公開の仕組みを使うため、Xの変更で動かなくなることがあります。

### Xの別アカウントフォロー

Xのアカウントメニューに追加済みの別アカウントから、プロフィールの相手をフォロー・解除できます。

1. プロフィールのフォローボタンの横にある「⌄」を押す
2. 「フォロー」と出ているアカウントを押すとフォローする。「フォロー中」のアカウントを押すと、確認してから解除する

- X本来のフォローボタンは、これまでどおり閲覧中のアカウント用です。
- 鍵アカウントが相手の場合はフォロー申請になります。申請の取り消しには対応していません。
- 1回の操作で、1つのアカウントから1人だけを対象にします。自動での再送はしません。
- Xの非公開の仕組みを使うため、Xの変更で動かなくなることがあります。

### Xのブックマークまとめ

Xのアカウントメニューに追加済みの全アカウントのブックマークを、専用ページに1つにまとめます。

1. Xのブックマークページ（新しいUIでは「履歴」の「ブックマーク」）を開き、上部の「全アカウントをまとめて見る」を押す
2. 本文・投稿者の検索、アカウント、画像・動画、並び順で絞り込む。投稿を押すとXで開く
3. 「削除」を押して確認すると、そのアカウントのブックマークから削除する。複数のアカウントで保存した投稿は、削除するアカウントを選べる

- 読み込みと削除には、Xのタブを1つ開いておく必要があります。保存済みの一覧を見るだけなら不要です。
- 初回は全件を読み、一覧をこのブラウザの中だけに保存します。次からは新しい分だけを読みます。Xやほかのアプリで消した分は「⋯」の「全件を読み直す」で反映します。
- 保存した一覧は「⋯」の「保存した一覧を消す」で消せます。ログアウトしたアカウントの分も、消すまで残ります。
- フォルダー分けには対応していません。
- Xの非公開の仕組みを使うため、Xの変更で動かなくなることがあります。

### MTGを聞かせる（試作・既定OFF）

オンラインMTGを受けているタブの音声（相手側 = `other`）と自分のマイク（`self`）を別々に録音し、約25秒ごとの WAV チャンクとして自宅PCの browser-relay へ保存します。将来 Muse（千咲）が直近の議論を踏まえて答えるための土台で、現段階では保存までです（文字起こし・取得APIは未実装）。

> ⚠️ **録音してよいMTGか必ず確認してください。** 参加者への告知・同意、社内規程、録音禁止の会議ではないかを確認してから開始してください。

1. ポップアップの「機能」で「MTGを聞かせる（試作）」をオンにする
2. browser-relay とペアリング済みであること。中継側で端末にMTG用途を許可する（`node cli.js scopes --device-id <ID> --scopes bridge,mtg`）
3. 自分の声も録る場合は、ポップアップの「マイクを許可する（別タブ）」から一度だけ許可する（許可しなければ相手側だけ録音）
4. MTGのタブを前面にして拡張アイコン → 「このタブのMTGを聞かせる」。状態欄に経過時間・送信数・対象タブ名が出ます
5. 「録音を停止」、またはタブを閉じる・別ページへ移動すると終了します。自動開始・ブラウザー再起動後の自動再開はしません

録音中もタブの音はそのまま聞こえます。中継上の保存先は `%USERPROFILE%\.shirafuka-browser-bridge\mtg\<開始時刻>_<sessionId>\` です。詳しくは [docs/mtg-listen.md](docs/mtg-listen.md)。Chrome 116 以降が前提で、Vivaldi では未検証です。

## 機能のオン・オフ

ポップアップの「機能」欄で切り替えます。切り替えると開いているタブへすぐ反映され、ページの再読み込みは不要です。

- オフにすると、その機能のボタン・欄・キー操作はページから取り除かれます
- 設定は `chrome.storage.sync` の `shirafuka.features` に保存されます

## ファイル構成

```
manifest.json                 拡張機能の定義
src/
  content/
    shared.js                 機能フラグの読み出し（コンテンツスクリプト共通）
    calendar-dom-adapter.js   GoogleカレンダーのDOM操作
    calendar.js               プリセット欄と切り替え処理
    calendar.css              プリセット欄のスタイル
    bookwalker.js             「全てチェック」ボタンと一括選択
    bookwalker.css            ボタンのスタイル
    ctrl-enter-core.js        対象サイト定義とキー判定（DOM非依存）
    ctrl-enter.js             Enter=改行 / Ctrl+Enter=送信の組み込み
    momonga-adblock.js        とあるサイトの広告除去
    momonga-reader.js         とあるサイトの横めくりビューア
    x-account-core.js         Xの「/」判定・絞り込み・投稿内容の照合（DOM非依存）
    x-account.js / .css       Xの投稿欄に出す選択画面
    x-account-ui.js           Xの各機能で共有する画面部品と通知
    x-follow.js               プロフィールの別アカウントフォロー
    x-bookmarks.js            ブックマークページのボタンと、専用ページへの中継
    x-account-net.js          Xの通信の解析（ページ側）
    x-account-page.js         選んだアカウントとしての投稿・フォローと、ブックマークの読み取り・削除（ページ側）
  bookmarks/                  全アカウントのブックマークをまとめる専用ページ
  mtg/                        MTG録音（試作）：SW側・offscreen・AudioWorklet・WAV分割・マイク許可ページ
  lib/
    features.js               機能フラグ（ポップアップ側）
    messages.js               メッセージ種別（`presets:` 名前空間）
    preset.js                 プリセットの判定ロジック
  popup/                      統合ポップアップ
  icons/                      アイコンと生成スクリプト
tests/                        自動テスト
docs/feasibility.md           統合時の調査メモ
```

## 開発

```powershell
npm test                      # 単体テスト
npm run check                 # 構文チェック
npm run test:browser          # 実際のChromiumで既存機能を確認
npm --prefix browser-relay ci --ignore-scripts
npm --prefix browser-relay test   # 中継の認証、失効、MCP接続
npm run test:bridge:page      # 実Chromiumで共有文書上の限定操作を確認
npm run test:bridge:e2e       # 新しいChromiumの一時プロファイル2つで手動共有を確認
npm run test:bridge:tabs      # 自動タブ選択・新規作成・権限オフを確認
npm run test:x                # 模擬のx.comで投稿アカウントの選択を確認（実際のXへは通信しない）
npm run test:x:follow         # 模擬のx.comで別アカウントフォローを確認（実際のXへは通信しない）
npm run test:x:new            # 新しいUIのx.comを模して、上の2機能を確認（実際のXへは通信しない）
npm run test:x:bookmarks      # 模擬のx.comでブックマークまとめを確認（実際のXへは通信しない）
npm run test:mtg              # 実Chromiumで MTG録音の開始→チャンク保存→停止→タブクローズ終了を確認
```

ブラウザテストは Playwright を使います。このリポジトリの依存には含めていないため、`PLAYWRIGHT_MODULE_PATH` で導入先を指定するか、既定の探索先（`%USERPROFILE%\Documents\Program\codex-web-debug-tools`）に Playwright がある状態で実行してください。Chromiumは `CHROMIUM_PATH` で明示できます。共有の通しテストは `Extensions.triggerAction` 対応の新しいChromiumと、一時証明書を作るOpenSSL（`OPENSSL_PATH` で指定可）が必要です。テスト用のHTTPS/WSS中継と一時ブラウザだけを使い、実際のTailscale設定や既存プロファイルは変更しません。

> `npm test` は `node --test` ではなく `node tests/run-all.js` を使っています。DSHのサンドボックス下では `node --test` がテストファイルごとに子プロセスを起動できず `EPERM` になるためです。

アイコンの再生成:

```powershell
pwsh -NoProfile -File src/icons/generate-icons.ps1
```

## 権限

- `storage` — プリセットと機能フラグの保存
- `https://calendar.google.com/*` — プリセット欄の挿入と表示カレンダーの切り替え
- `https://bookwalker.jp/*` — 「全てチェック」ボタンの挿入
- `https://www.pixiv.net/jump.php*` — 外部リンク確認ページからリンク先への移動
- `https://chatgpt.com/*` `https://chat.openai.com/*` `https://claude.ai/*` `https://gemini.google.com/*` `https://chat.google.com/*` `https://mail.google.com/chat/*` `https://muse.ai/*` `https://www.muse.ai/*` — Ctrl+Enter送信の組み込み
- `https://x.com/*` — 投稿アカウントの選択、別アカウントフォロー、ブックマークの読み取りと削除。認証情報はX自身の通信からメモリ上で借りるだけで、保存も外部送信もしません

- `declarativeNetRequest` — 広告配信ドメインへのリクエストをブロックします。ルールは `rules/adblock.json` にあります。
- `activeTab`・`scripting`・`webNavigation` — DSHで共有するときだけ選んだ文書を操作し、ページ遷移を検知して共有を終了
- `http://127.0.0.1/*` と `https://*.ts.net/*`（任意） — 設定時に許可した中継へ接続。
- HTTP/HTTPSの全サイト（任意） — 「DSHから新規・既存タブを使う」をオンにする場合だけ要求します。オフでも手動共有が使えます。`debugger` 権限は使いません。
- `tabCapture` — 「MTGを聞かせる（試作）」で、本人が開始ボタンを押したアクティブなタブの音声だけを取得します。
- `offscreen` — 録音（`USER_MEDIA`）とタブ音声の再生戻し（`AUDIO_PLAYBACK`）を行う非表示の文書を、録音中だけ作ります。
- マイク（ブラウザーのサイト許可） — 自分の声を録る場合だけ、拡張機能のページで本人が許可します。

既存3機能は外部への送信や追加の認証を行いません。DSHブラウザ共有は、本人が共有したページの読み取り結果を中継してDSHへ渡します。結果はDSHの会話履歴や利用モデルに渡り得るので、機密情報が表示されたページは共有しないでください。
MTG録音は、本人が開始したときだけ音声を自分の中継（既定はこのPCのループバック）へ送り、中継のローカルフォルダーに保存します。外部サービスへは送りません。

## 元にした拡張機能

- [google-calendar-preset-switcher](https://github.com/shirafukayayoi/google-calendar-preset-switcher) v0.5.5
- [BookWalker-All-Checking](https://github.com/shirafukayayoi/BookWalker-All-Checking) v1.0.0

このリポジトリを正本とし、以降の変更はここへ行います。

## ライセンス

MIT（[LICENSE](LICENSE)）
