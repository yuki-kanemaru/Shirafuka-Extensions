// 同梱の本物のDSH MCPクライアントで、中継のプロトコル交渉とツール発見を検証する。
// Windows Desktop は ELECTRON_RUN_AS_NODE=1 と DSH_NODE_EXECUTABLE を使用する。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startRelay } from '../../browser-relay/relay.js';

if (!process.env.DSH_INSTALL_DIR) throw new Error('DSH_INSTALL_DIR を設定してください。');
const require = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'));
const packageVersion = require('./package.json').version;
const { probeServer } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-mcp-client')));
const mcpToken = randomBytes(32).toString('base64url');
const token = randomBytes(32).toString('base64url');
const relay = await startRelay({ token, mcpToken, memory: true, browserPort: 0, privatePort: 0 });
try {
  // credential はこのテストプロセスのメモリにだけ置く。本番のストアは使わない。
  const patch = await readFile(new URL('../../dsh-browser-bundle/cordis.patch.yml', import.meta.url), 'utf8');
  const binding = /^\s*Authorization: '(Bearer \$\{credential:([A-Z_]+)\})'\s*$/m.exec(patch);
  assert.ok(binding, 'MCPバンドルの認証設定が見つかりません。');
  const [ , authorization, reference ] = binding;
  const result = await probeServer({ get(name) {
    return name === 'credentials' ? { resolve: async (ref) => ref === reference ? { value: mcpToken, source: 'test' } : undefined } : undefined;
  } }, {
    serverName: 'shirafuka_browser', transport: 'streamable-http',
    url: `http://127.0.0.1:${relay.privatePort}/mcp`, expandTemplates: true,
    headers: { Authorization: authorization }, closeTimeoutMs: 1500
  }, { timeoutMs: 5000 });
  assert.ok(result.ok, result.ok ? '' : result.message);
  assert.deepEqual([...result.toolNames].sort(), ['click_element', 'fill_draft', 'list_browsers', 'list_shared_pages', 'list_tabs', 'open_tab', 'read_page', 'scroll_page', 'use_tab']);
  assert.equal(result.closeError, undefined);
  console.log(`DSH ${packageVersion} の同梱MCPクライアントで認証・接続・ツール9件の発見を確認しました。`);
} finally {
  await relay.close();
}
