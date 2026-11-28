import * as cp from 'node:child_process';
import * as net from 'node:net';
import * as path from 'node:path';

/** Strip terminal colour sequences from child output before logging. */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

/** Keep only the tail of a long log so diagnostics stay bounded. */
export function tail(text: string, max = 8000): string {
  return text.length <= max ? text : text.slice(-max);
}

/** Resolve the platform's taskkill/ComSpec paths without relying on PATH. */
function systemRootFile(name: string): string {
  return process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', name) : name;
}

function comSpec(): string {
  return process.env.ComSpec ?? systemRootFile('cmd.exe');
}

export { comSpec };

/** Whether a process spawned with `detached` owns a process group we can signal. */
const POSIX_GROUP = process.platform !== 'win32';

/**
 * Kill a child and its descendants. Resolves when the child's `close` event
 * fires or after a short safety timeout. Never throws.
 */
export function killProcessTree(child: cp.ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return Promise.resolve();
  }
  const pid = child.pid;
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const safety = setTimeout(finish, 8000);
    safety.unref?.();
    child.once('close', () => {
      clearTimeout(safety);
      finish();
    });

    if (process.platform === 'win32') {
      const taskkill = cp.spawn(systemRootFile('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      taskkill.on('error', () => {
        try {
          child.kill();
        } catch {
          /* already gone */
        }
      });
    } else {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        try {
          child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
      }
      const escalate = setTimeout(() => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already gone */
          }
        }
      }, 3000);
      escalate.unref?.();
    }
  });
}

/**
 * Synchronous last-resort cleanup for extension deactivation, where the
 * extension host can exit before an asynchronous taskkill completes.
 */
export function killProcessTreeSync(child: cp.ChildProcess | undefined): void {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  if (process.platform === 'win32') {
    try {
      const result = cp.spawnSync(systemRootFile('taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000
      });
      if (result.error) child.kill();
    } catch {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Mark a non-Windows child as the leader of its own process group. */
export function detachedForPlatform(): boolean {
  return POSIX_GROUP;
}

/** Try to listen on `port` and close immediately; false when it is taken. */
export function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

/** Ask the operating system for an unused loopback port. */
export function findFreePort(host = '127.0.0.1'): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen({ port: 0, host, exclusive: true }, () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('the OS returned no port'))));
    });
  });
}
