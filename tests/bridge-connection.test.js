import test from 'node:test';
import assert from 'node:assert/strict';
import { getEndpoint, relayReachable } from '../src/bridge/connection.js';

const endpoint = getEndpoint('http://127.0.0.1:52863');

test('中継の到達確認は資格情報を送らず、従来版の応答にも対応する', async () => {
  for (const status of [403, 405]) {
    assert.equal(await relayReachable(endpoint, async (url, init) => {
      assert.equal(url, 'http://127.0.0.1:52863/pair');
      assert.equal(init.method, 'HEAD');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.body, undefined);
      return { status };
    }), true);
  }
});

test('拒否された接続や予期しない応答は再接続待ちにする', async () => {
  assert.equal(await relayReachable(endpoint, async () => { throw new TypeError('fetch failed'); }), false);
  assert.equal(await relayReachable(endpoint, async () => ({ status: 200 })), false);
});
