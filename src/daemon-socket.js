import { createHash } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import net from 'node:net';

function staleSocket(socketPath) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    socket.setTimeout(1000, () => socket.destroy(new Error('Timed out checking existing daemon socket')));
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', (err) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') resolve(true);
      else reject(err);
    });
  });
}

export async function claimDaemonSocket(socketPath) {
  // Linux releases this lock on process exit, even if the filesystem socket is left behind.
  // Bind it before probing or removing that socket so concurrent launches cannot reap a new listener.
  const lockName = '\0z-termd-' + createHash('sha256').update(socketPath).digest('hex');
  const lock = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    lock.once('error', reject);
    lock.listen(lockName, resolve);
  });
  const release = () => new Promise((resolve) => lock.close(resolve));
  try {
    let existing;
    try {
      existing = lstatSync(socketPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    if (existing) {
      if (!existing.isSocket() || existing.uid !== process.getuid()) {
        throw new Error(`Refusing to replace socket path: ${socketPath}`);
      }
      if (!await staleSocket(socketPath)) {
        throw Object.assign(new Error(`Daemon socket already in use: ${socketPath}`), { code: 'EADDRINUSE' });
      }
      try {
        const current = lstatSync(socketPath);
        if (current.ino !== existing.ino || current.dev !== existing.dev) {
          throw new Error(`Daemon socket changed during startup: ${socketPath}`);
        }
        unlinkSync(socketPath);
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
    }
    return release;
  } catch (err) {
    await release();
    throw err;
  }
}
