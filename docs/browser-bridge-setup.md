# MTG録音の中継の導入

「MTGを聞かせる（試作）」は、ブラウザ拡張、自宅PCの中継サービス（browser-relay）の2つで動きます。DSHから文字起こしを取得する場合は、DSH用のMCPバンドルも使います。録音の操作と保存先は [mtg-listen.md](mtg-listen.md) を参照してください。
## 1. 自宅PCの中継を準備する

Node.js 22以上を用意し、リポジトリの直下で `npm --prefix browser-relay ci --ignore-scripts` を実行します。中継専用のPowerShellで、独立した32バイト以上の鍵を生成して設定します。次のコマンドは鍵を画面に表示しません。本番で再起動をまたいで使う場合は、両方を本人だけが読めるパスワード管理ツールなどに保存し、起動時に同じ値を設定してください。Git、同期ストレージ、チャットに貼らないでください。

```powershell
$env:SHIRAFUKA_BROWSER_BRIDGE_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
$env:SHIRAFUKA_BROWSER_MCP_TOKEN = node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64url'))"
node browser-relay/cli.js start
```

中継が起動している間だけ録音を保存できます。MCP・管理口は `http://127.0.0.1:52864`、拡張口は `http://127.0.0.1:52863`。外部に出す場合も **52864を公開しない** でください。

### WindowsのDSH Desktopで登録済みの中継を起動する

リポジトリの直下で `pwsh -NoProfile -File .\browser-relay\desktop.ps1 start` を実行します。DSHのローカル認証情報に保存した中継鍵と端末登録を再利用するため、同じブラウザを毎回ペアリングする必要はありません。起動中はターミナルを開いたままにしてください。停止しても登録は残ります。Windowsの自動起動は設定しません。このコマンドは自宅PC内の接続専用です。

## 2. DSHにMCPを登録する

DSHの認証情報として `SHIRAFUKA_BROWSER_MCP_TOKEN` を設定します。管理鍵 `SHIRAFUKA_BROWSER_BRIDGE_TOKEN` は登録しません。現在のDSHでは、任意の認証情報キーを入力する標準画面は確認できていません。DSHのローカル認証情報ファイル（`$DSH_HOME/.credentials.yaml`。既定では `~/.dsh/.credentials.yaml`）の既存 `refs:` に、次の1行を追加します。既存の `refs:` や `records:` を上書きせず、`refs:` がない場合だけルートに追加してください。ファイルがない場合はルートに `version: 1` も必要です。このファイルはOSのアクセス制御で保護してください。

```yaml
refs:
  SHIRAFUKA_BROWSER_MCP_TOKEN: '<中継と同じMCP鍵>'
```

手動起動のDSHでは、起動元の環境変数にMCP鍵を設定する方法もあります（すでに動いているDSHは、あとからPowerShellで設定した環境変数を継承しません）。

DSHの「プラグイン」→「プラグインを追加」でローカルの `dsh-browser-bundle` ディレクトリを選びます。中継が起動していて credential が解決できたら、DSHのチャットで「直近のMTGの内容を教えて」と依頼します（ツールは `mtg_latest`）。録音がまだない場合は `no_sessions` が正常です。導入のためにこの手順がDSHを自動再起動することはありません。

## 3. 録音するブラウザを登録する

録音に使うChrome系ブラウザで、このリポジトリを展開して拡張機能として読み込みます。すでに読み込んでいる場合は拡張機能管理画面から再読み込みします。拡張機能管理画面で、`Shirafuka Extensions` の32文字のIDを確認します。展開先によってIDが異なることがあるので、端末ごとに実物を確認してください。

自宅PCで中継を起動したときと同じ管理鍵を設定した別PowerShellから、名前、拡張ID、用途を指定します。表示されたペアリングコードは拡張の登録欄にだけ入れます（短時間・1回限り）。

```powershell
node browser-relay/cli.js pair --label '自宅Windows' --extension-id '<拡張ID>' --scopes bridge,mtg
```

拡張アイコンを開き、「機能」欄の「MTG録音の接続設定を開く」を押します。開いた設定タブで接続先とペアリングコードを入力し、「ペアリング」を押して、表示されたアクセス許可を確認します。自宅側の接続先は `http://127.0.0.1:52863`。手元端末は後述の Tailscale Serve のHTTPS接続先です。端末ごとに別名と別コードを使います。「状態を確認」で中継への到達を確かめられます。

ペアリング済みの端末は、拡張を更新してもペアリングし直す必要はありません。用途 `mtg` がない端末は、次のコマンドで追加します。

```powershell
node browser-relay/cli.js scopes --device-id '<ID>' --scopes bridge,mtg
```
## 4. Tailscale経由で手元側も接続する場合

この機能は、DSH Web画面などの既存の公開設定を変更しません。中継をTailscaleに出す前に、管理者のPowerShellで `tailscale serve status` と `tailscale funnel status` を確認し、既存リスナーと重ならないポートを確保し、tailnet Grants で自分の必要な端末に限定してください。以下の `11443` は空いている場合の例です。既存設定を置き換えたり Funnel を使ったりしないでください。

中継を起動するPowerShellで、ブラウザが使う `.ts.net` のホスト名とポート（schemeやpathなし）を設定します。設定後に中継を起動します。

```powershell
$env:SHIRAFUKA_BROWSER_BRIDGE_HOST = '<ホスト>.ts.net:11443'
node browser-relay/cli.js start
```

衝突・公開範囲に問題がないことを確認してから、管理者のPowerShellで、このポートだけを Serve に設定します。

```powershell
tailscale serve --bg --https=11443 http://127.0.0.1:52863
```

手元側の拡張では `https://<ホスト>.ts.net:11443` を指定します。HTTPS未設定のtailnetではTailscale側の同意が必要です。拡張を読み込めないブラウザ（スマホの一般的なChromeなど）では録音できません。

## 端末の取り消し

```powershell
node browser-relay/cli.js list
node browser-relay/cli.js revoke --device-id '<ID>'
```

Serveを停止する場合は、今回中継専用に割り当てたポート**だけ**を解除します。例: `tailscale serve --https=11443 off`。`tailscale serve reset` は他の設定も消すため使いません。
