// 一時証明書を使い、Serve と同じく TLS を終端して拡張入口だけに転送する。
import { spawnSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:tls';

export async function makeTlsFixture(browserPort) {
  const hostname = 'bridge-fixture.test-tailnet.ts.net';
  const directory = await mkdtemp(path.join(tmpdir(), 'shirafuka-bridge-tls-'));
  try {
    const gitOpenSsl = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
    const executable = process.env.OPENSSL_PATH ?? (process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl');
    const generated = spawnSync(executable, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', `/CN=${hostname}`, '-addext', `subjectAltName=DNS:${hostname}`, '-keyout', 'fixture.key', '-out', 'fixture.crt'],
    { cwd: directory, windowsHide: true, timeout: 10000, stdio: 'ignore' });
    if (generated.status !== 0) throw new Error('テスト用証明書を生成できません。OPENSSL_PATH を確認してください。');
    const [key, cert] = await Promise.all(['fixture.key', 'fixture.crt'].map((name) => readFile(path.join(directory, name))));
    const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' });
    const pin = createHash('sha256').update(spki).digest('base64');
    const sockets = new Set();
    const server = createServer({ key, cert, minVersion: 'TLSv1.2' }, (client) => {
      const upstream = connect(typeof browserPort === 'function' ? browserPort() : browserPort, '127.0.0.1');
      const close = () => { client.destroy(); upstream.destroy(); };
      client.on('error', close).on('close', close);
      upstream.on('error', close).on('close', close);
      client.pipe(upstream).pipe(client);
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const authority = `${hostname}:${server.address().port}`;
    return {
      authority, origin: `https://${authority}`,
      chromeArgs: [`--host-resolver-rules=MAP ${hostname} 127.0.0.1`, `--ignore-certificate-errors-spki-list=${pin}`, '--no-proxy-server'],
      close: async () => {
        const done = new Promise((resolve) => server.close(resolve));
        for (const socket of sockets) socket.destroy();
        await done;
      }
    };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}
