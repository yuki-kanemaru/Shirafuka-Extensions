// サンドボックス環境では `node --test` がテストファイルごとに子プロセスを起動できず EPERM になる。
// そのため全テストを1プロセスへ読み込んで実行する。
import "./manifest.test.js";
import "./preset.test.js";
import "./context-lifecycle.test.js";
import "./features.test.js";
import "./bookwalker.test.js";
import "./momonga-adblock.test.js";
import "./momonga-reader.test.js";
import "./pixiv-jump.test.js";
import "./x-account.test.js";
import "./x-bookmarks.test.js";
import "./ctrl-enter.test.js";
import "./tab-control.test.js";
import "./bridge-connection.test.js";
import "./tab-indicator.test.js";
import "./mtg-core.test.js";
