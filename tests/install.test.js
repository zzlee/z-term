import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

test('shell scripts pass POSIX sh -n syntax checks', async () => {
  for (const rel of ['install.sh', 'bin/z-term', 'scripts/build-release.sh']) {
    await execFile('sh', ['-n', path.join(ROOT_DIR, rel)]);
  }
});

test('release tarball installs, starts, restarts, stops, and uninstalls cleanly', async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'z-term-install-test-'));
  const distDir = path.join(tmpDir, 'dist');
  const ztermHome = path.join(tmpDir, '.local', 'share', 'z-term');
  const binDir = path.join(tmpDir, 'bin');
  const stateDir = path.join(tmpDir, 'state');
  const cliPath = path.join(binDir, 'z-term');
  const port = await getFreePort();
  const token = 'test-install-secret';

  const env = {
    ...process.env,
    ZTERM_HOME: ztermHome,
    ZTERM_BIN_DIR: binDir,
    ZTERM_STATE_DIR: stateDir,
    ZTERM_DAEMON_SOCK: path.join(stateDir, 'daemon.sock'),
    ZTERM_UPLOAD_DIR: path.join(stateDir, 'uploads'),
    ZTERM_HOST: '127.0.0.1',
    ZTERM_PORT: String(port),
    ZTERM_TOKEN: token,
    ZTERM_NO_SYSTEMD: '1',
  };

  t.after(async () => {
    if (existsSync(cliPath)) {
      await execFile(cliPath, ['stop', '--all'], { env }).catch(() => {});
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // 1. Build release tarball (including standalone + bundled mock GUI binary)
  const mockGuiPath = path.join(tmpDir, 'mock-z-term-gui');
  writeFileSync(mockGuiPath, '#!/bin/sh\nprintf \'mock-z-term-gui %s\\n\' "$*"\n');
  chmodSync(mockGuiPath, 0o755);

  await execFile(
    path.join(ROOT_DIR, 'scripts', 'build-release.sh'),
    ['--out', distDir, '--reuse-node-modules', '--gui-bin', mockGuiPath],
    { cwd: ROOT_DIR }
  );

  const osSlug = process.platform === 'darwin' ? 'darwin' : 'linux';
  const archSlug = process.arch === 'arm64' ? 'arm64' : 'x64';
  const archivePath = path.join(distDir, `z-term-${osSlug}-${archSlug}.tar.gz`);
  const standaloneGuiPath = path.join(distDir, `z-term-gui-${osSlug}-${archSlug}`);
  assert.ok(existsSync(archivePath), `expected archive at ${archivePath}`);
  assert.ok(existsSync(`${archivePath}.sha256`));
  assert.ok(existsSync(standaloneGuiPath), `expected standalone GUI at ${standaloneGuiPath}`);
  assert.ok(existsSync(`${standaloneGuiPath}.sha256`));

  // 2. Run install.sh against the built archive
  const installOut = await execFile('sh', [path.join(ROOT_DIR, 'install.sh')], {
    env: { ...env, ZTERM_ARCHIVE: archivePath },
    timeout: 60_000,
  });
  assert.match(installOut.stdout, /Installed successfully/);
  assert.ok(existsSync(cliPath));
  assert.ok(existsSync(path.join(binDir, 'z-term-gui')));
  assert.ok(existsSync(path.join(ztermHome, 'env')));
  assert.ok(existsSync(path.join(ztermHome, 'app', 'server.js')));

  // 3. Verify health endpoint and static/vendor assets under a dotfile install path
  const baseUrl = `http://127.0.0.1:${port}`;
  for (const assetPath of ['/', '/app.js', '/vendor/xterm/xterm.mjs', '/vendor/xterm/xterm.css']) {
    const assetRes = await fetch(`${baseUrl}${assetPath}`);
    assert.equal(assetRes.status, 200, `expected 200 for ${assetPath}`);
  }

  const unauthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(unauthRes.status, 401);

  const healthRes = await fetch(`${baseUrl}/api/health`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.authRequired, true);
  assert.equal(health.daemonEnabled, true);

  // 4. Verify CLI status, gui wrapper, & restart
  const statusOut = await execFile(cliPath, ['status'], { env });
  assert.match(statusOut.stdout, /z-term: running/);

  const guiOut = await execFile(cliPath, ['gui', '--version'], { env });
  assert.match(guiOut.stdout, /mock-z-term-gui --version/);

  await execFile(cliPath, ['restart'], { env });
  const afterRestart = await fetch(`${baseUrl}/api/health`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(afterRestart.status, 200);

  // 5. Verify stop --all and uninstall --purge
  await execFile(cliPath, ['stop', '--all'], { env });
  await assert.rejects(() => fetch(`${baseUrl}/api/health`));

  await execFile(cliPath, ['uninstall', '--purge'], { env });
  assert.equal(existsSync(cliPath), false);
  assert.equal(existsSync(path.join(binDir, 'z-term-gui')), false);
  assert.equal(existsSync(ztermHome), false);
  assert.equal(existsSync(stateDir), false);
});
