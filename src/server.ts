import * as cp from 'node:child_process';
import type { ResolvedDsh } from './command';
import { buildCmdLine } from './command';
import {
  comSpec,
  detachedForPlatform,
  killProcessTree,
  killProcessTreeSync,
  stripAnsi,
  tail
} from './processes';

export type DshServerStatus = 'stopped' | 'starting' | 'ready' | 'failed';

/** Everything needed to talk to a running `dsh web` listener. */
export interface DshServerInfo {
  /** Loopback origin without the launch token, for example `http://127.0.0.1:59769`. */
  baseUrl: string;
  port: number;
  /** Cookie header value (`name=value`) minted by exchanging the launch token. */
  cookie: string;
  /** The tokenized startup URL. Never log this value. */
  authenticatedUrl: string;
}

export interface DshServerState {
  status: DshServerStatus;
  info?: DshServerInfo;
  error?: string;
  /** Present after a process exit that the owner did not request. */
  exit?: { code: number | null; signal: NodeJS.Signals | null; durationMs: number };
}

export interface DshServerOptions {
  dsh: ResolvedDsh;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** Prefix-free log sink; the owner adds timestamps and categories. */
  log: (line: string) => void;
  /** State transitions, including crashes after a successful start. */
  onState?: (state: DshServerState) => void;
  /** Startup deadline in milliseconds. Defaults to 90 seconds. */
  startupTimeoutMs?: number;
}

/** How much child output to retain for error reports. */
const MAX_TAIL = 12_000;

/** Regex for the only startup line the extension needs. */
const URL_LINE = /^dsh web:\s+(https?:\/\/\S+)\s*$/;

/**
 * Owns exactly one `dsh web --no-open` process.
 *
 * The launch token is printed once on stdout; it is exchanged here (without a
 * browser) for the signed session cookie, and the cookie then authenticates
 * every API call the extension or its local proxy makes.
 */
export class DshServer {
  private child?: cp.ChildProcess;
  private state: DshServerState = { status: 'stopped' };
  private currentInfo?: DshServerInfo;
  private stderr = '';
  private stdoutTail = '';
  private stopping = false;
  private startedAt = 0;
  private settled = false;
  private startResolve?: (info: DshServerInfo) => void;
  private startReject?: (error: Error) => void;
  private startupTimer?: NodeJS.Timeout;

  constructor(private readonly options: DshServerOptions) {}

  get info(): DshServerInfo | undefined {
    return this.currentInfo;
  }

  get currentState(): DshServerState {
    return this.state;
  }

  get stderrTail(): string {
    return tail(this.stderr);
  }

  /**
   * Spawn the server and resolve once the launch token has been exchanged and a
   * cookie-authenticated request to the index succeeds.
   */
  start(): Promise<DshServerInfo> {
    if (this.child) return Promise.reject(new Error('the dsh server is already running'));
    this.stopping = false;
    this.settled = false;
    this.startedAt = Date.now();
    this.setState({ status: 'starting' });

    const { dsh, args } = this.options;
    const command = dsh.kind === 'cmd' ? comSpec() : dsh.file;
    const spawnArgs =
      dsh.kind === 'cmd' ? ['/d', '/s', '/c', buildCmdLine(dsh.file, args)] : args;

    this.options.log(`spawn: ${dsh.file} ${redactArgs(args)}`);
    this.options.log(`cwd: ${this.options.cwd}`);

    let child: cp.ChildProcess;
    try {
      child = cp.spawn(command, spawnArgs, {
        cwd: this.options.cwd,
        env: { ...process.env, ...this.options.env, NO_COLOR: '1', FORCE_COLOR: '0' },
        windowsHide: true,
        windowsVerbatimArguments: dsh.kind === 'cmd',
        detached: detachedForPlatform(),
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      const message = `Could not start dsh: ${errorMessage(error)}`;
      this.setState({ status: 'failed', error: message });
      return Promise.reject(new Error(message));
    }

    this.child = child;
    const deadline = this.options.startupTimeoutMs ?? 90_000;
    this.startupTimer = setTimeout(() => {
      void this.failStartup(`dsh web did not become healthy within ${Math.round(deadline / 1000)} seconds.`);
    }, deadline);

    const startPromise = new Promise<DshServerInfo>((resolve, reject) => {
      this.startResolve = resolve;
      this.startReject = reject;
    });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    let stdoutBuffer = '';
    child.stdout?.on('data', (chunk: string) => {
      stdoutBuffer += stripAnsi(chunk);
      let index: number;
      while ((index = stdoutBuffer.indexOf('\n')) >= 0) {
        const line = stdoutBuffer.slice(0, index).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(index + 1);
        this.handleStdoutLine(line);
      }
      if (stdoutBuffer.length > 32_768) {
        stdoutBuffer = '';
      }
    });

    child.stderr?.on('data', (chunk: string) => {
      const clean = stripAnsi(chunk);
      this.stderr = tail(this.stderr + clean, MAX_TAIL);
      for (const line of clean.split(/\r?\n/)) {
        if (line.trim()) this.options.log(`stderr: ${redactTokens(line)}`);
      }
    });

    child.on('error', (error) => {
      const message = `Could not start dsh: ${errorMessage(error)}`;
      this.stderr = tail(`${this.stderr}\n${message}`, MAX_TAIL);
      void this.failStartup(message);
    });

    child.on('close', (code, signal) => {
      this.child = undefined;
      if (this.stopping) return;
      if (!this.settled) {
        void this.failStartup(
          `dsh web exited with ${describeExit(code, signal)} before it printed a startup URL.`
        );
        return;
      }
      const durationMs = Date.now() - this.startedAt;
      const error = `dsh web exited unexpectedly (${describeExit(code, signal)}).`;
      this.options.log(error);
      this.currentInfo = undefined;
      this.setState({
        status: 'failed',
        error,
        exit: { code, signal, durationMs }
      });
    });

    return startPromise;
  }

  /** Stop the listener and its process tree. Safe to call more than once. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.clearStartupTimer();
    this.settleStart(false, new Error('dsh web was stopped before it became ready.'));
    const child = this.child;
    this.child = undefined;
    this.currentInfo = undefined;
    if (child) await killProcessTree(child);
    if (this.state.status !== 'stopped') this.setState({ status: 'stopped' });
  }

  /** Synchronous teardown for extension deactivation. */
  killNow(): void {
    this.stopping = true;
    this.clearStartupTimer();
    this.settleStart(false, new Error('dsh web was stopped before it became ready.'));
    killProcessTreeSync(this.child);
    this.child = undefined;
    this.currentInfo = undefined;
    this.state = { status: 'stopped' };
  }

  /** One authenticated request to the index; false when the listener or cookie is dead. */
  async checkHealth(): Promise<boolean> {
    const info = this.currentInfo;
    if (!info) return false;
    try {
      const response = await fetch(`${info.baseUrl}/?__health=1`, {
        redirect: 'manual',
        headers: { cookie: info.cookie },
        signal: AbortSignal.timeout(8000)
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch {
      return false;
    }
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    this.stdoutTail = tail(`${this.stdoutTail}\n${line}`, MAX_TAIL);
    if (!trimmed) return;

    const match = URL_LINE.exec(trimmed);
    if (match) {
      this.options.log('startup URL received (launch token hidden)');
      void this.authenticate(match[1]);
      return;
    }
    this.options.log(`stdout: ${redactTokens(trimmed)}`);
  }

  /** Exchange the launch token for the browser-session cookie, then verify it. */
  private async authenticate(launchUrl: string): Promise<void> {
    if (this.settled || this.stopping) return;
    let url: URL;
    try {
      url = new URL(launchUrl);
    } catch {
      await this.failStartup('dsh web printed an invalid startup URL.');
      return;
    }
    if (url.protocol !== 'http:') {
      await this.failStartup(
        `dsh web must listen on plain HTTP for the VS Code integration, but printed ${url.protocol}.`
      );
      return;
    }
    if (!isLoopbackHost(url.hostname)) {
      await this.failStartup(
        `dsh web printed a non-loopback address (${url.hostname}); the extension only embeds a local server.`
      );
      return;
    }

    try {
      this.options.log(`exchange launch token at ${url.origin}${url.pathname}`);
      const tokenResponse = await fetch(url.href, {
        redirect: 'manual',
        headers: { accept: 'text/html' },
        signal: AbortSignal.timeout(15_000)
      });
      await tokenResponse.body?.cancel();

      const setCookie = firstSetCookie(tokenResponse.headers);
      if (!setCookie) {
        await this.failStartup(
          `dsh web rejected the launch token (HTTP ${tokenResponse.status}) and set no session cookie.`
        );
        return;
      }
      const cookie = setCookie.split(';', 1)[0]?.trim() ?? '';
      if (!cookie.includes('=')) {
        await this.failStartup('dsh web returned an unparsable session cookie.');
        return;
      }

      const baseUrl = url.origin;
      const verify = await fetch(`${baseUrl}/?__verify=1`, {
        redirect: 'manual',
        headers: { cookie },
        signal: AbortSignal.timeout(15_000)
      });
      const contentType = verify.headers.get('content-type') ?? '';
      const bytes = await verify.arrayBuffer();
      if (verify.status !== 200 || !contentType.toLowerCase().includes('text/html')) {
        await this.failStartup(
          `The dsh web session cookie was rejected (HTTP ${verify.status} ${contentType || 'no content type'}).`
        );
        return;
      }
      if (bytes.byteLength === 0) {
        await this.failStartup('dsh web returned an empty UI document.');
        return;
      }
      // A stop/restart can land while the token exchange is in flight; never
      // resurrect a server the owner already tore down.
      if (this.settled || this.stopping) return;

      const port = Number(url.port || (url.protocol === 'http:' ? 80 : 443));
      const info: DshServerInfo = { baseUrl, port, cookie, authenticatedUrl: url.href };
      this.currentInfo = info;
      this.settleStart(true);
      this.options.log(`ready on ${baseUrl} (authenticated)`);
      this.setState({ status: 'ready', info });
    } catch (error) {
      await this.failStartup(`Could not authenticate to dsh web: ${errorMessage(error)}`);
    }
  }

  private async failStartup(message: string): Promise<void> {
    if (this.settled) {
      // A crash after readiness is reported through the close handler.
      return;
    }
    this.clearStartupTimer();
    const details = this.stderr.trim();
    const error = new Error(details ? `${message}\n\n${details}` : message);
    this.options.log(`startup failed: ${message}`);
    if (details) this.options.log(`stderr tail:\n${details}`);
    this.setState({ status: 'failed', error: message });
    this.settleStart(false, error);
    const child = this.child;
    this.child = undefined;
    this.stopping = true;
    await killProcessTree(child);
  }

  private settleStart(ok: boolean, error?: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.clearStartupTimer();
    if (ok) this.startResolve?.(this.currentInfo as DshServerInfo);
    else this.startReject?.(error ?? new Error('dsh web failed to start'));
    this.startResolve = undefined;
    this.startReject = undefined;
  }

  private clearStartupTimer(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = undefined;
    }
  }

  private setState(next: DshServerState): void {
    this.state = next;
    this.options.onState?.(next);
  }
}

/** First `Set-Cookie` header from a fetch response (Node exposes a list). */
function firstSetCookie(headers: Headers): string | undefined {
  const getSetCookie = (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  if (typeof getSetCookie === 'function') {
    const values = getSetCookie.call(headers);
    if (values.length > 0) return values[0];
  }
  const combined = headers.get('set-cookie');
  if (!combined) return undefined;
  return combined.split(/,(?=[^;,]+=)/)[0];
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(host);
}

function describeExit(code: number | null, signal: NodeJS.Signals | null): string {
  if (signal) return `signal ${signal}`;
  return code === null ? 'no exit code' : `exit code ${code}`;
}

function redactArgs(args: string[]): string {
  return args
    .map((arg) => (/^[A-Za-z0-9_-]+$/.test(arg) ? arg : JSON.stringify(arg)))
    .join(' ');
}

/** Keep launch tokens out of the output channel even on unexpected lines. */
function redactTokens(text: string): string {
  return text.replace(/([?&]token=)[^&\s]+/gi, '$1<redacted>');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
