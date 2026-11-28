import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { DshApi } from './api';
import { buildWebArgs, DshError, resolveDshCommand } from './command';
import { isPortFree } from './processes';
import { DshProxy } from './proxy';
import { DshServer, type DshServerState } from './server';
import { firstWorkspaceFolder, resolveSessionForFolder, samePath, type SessionChoice } from './session';
import { idleState, type UiState } from './state';
import { ChatSurface } from './view';

interface ExtensionConfig {
  path: string;
  args: string[];
  port: number;
  autoStart: boolean;
  reuseSession: boolean;
  autoOpenChat: boolean;
  maxRestarts: number;
}

const HEALTH_INTERVAL_MS = 15_000;
const HEALTH_FAILURES_BEFORE_RESTART = 2;

/**
 * Owns the whole lifecycle: start `dsh web` for the window's folder, pick the
 * folder's chat, expose the UI through the loopback proxy, and restart the
 * server when it dies.
 */
export class Controller implements vscode.Disposable {
  readonly surface: ChatSurface;

  private readonly context: vscode.ExtensionContext;
  private readonly output: vscode.OutputChannel;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly proxySecret = randomBytes(18).toString('base64url');

  private server?: DshServer;
  private proxy?: DshProxy;
  private api?: DshApi;
  private folder?: string;
  private choice?: SessionChoice;
  private ui: UiState = idleState('Starting DeepSeek Harness…');
  private generation = 0;
  private restartCount = 0;
  private readyAt = 0;
  private restartTimer?: NodeJS.Timeout;
  private healthTimer?: NodeJS.Timeout;
  private healthFailures = 0;
  private disposed = false;
  private configTimer?: NodeJS.Timeout;
  private appTitle = '';
  private iframeLoaded = false;

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.output = vscode.window.createOutputChannel('DeepSeek Harness');
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = 'dsh.statusMenu';
    this.statusBar.name = 'DeepSeek Harness';
    this.surface = new ChatSurface(context, {
      getState: () => this.ui,
      onMessage: (message) => this.onWebviewMessage(message)
    });
    this.statusBar.show();
    this.installListeners();
    this.renderStatusBar();
  }

  /** Called once by `activate`. */
  activate(): void {
    const config = this.readConfig();
    this.log('DeepSeek Harness activated');
    this.log(`dsh command: ${config.path}`);
    this.log(`launcher args: ${config.args.map(safeArg).join(' ')}`);
    void this.startForFolder('activation');
    if (config.autoOpenChat) this.surface.openPanel();
  }

  // ── Commands ────────────────────────────────────────────────────────────────

  openChat(): void {
    this.surface.openPanel();
  }

  /** Start a fresh chat in the current folder and reload the surfaces. */
  async newChat(): Promise<void> {
    if (!this.api || !this.folder || this.ui.phase !== 'ready') {
      void vscode.window.showWarningMessage('DeepSeek Harness is not ready yet.');
      return;
    }
    try {
      const choice = await resolveSessionForFolder(this.api, this.folder, {
        reuse: false,
        forceNew: true,
        log: (line) => this.log(`session: ${line}`)
      });
      if (!choice) throw new Error('no session was created');
      this.choice = choice;
      this.ui = {
        ...this.ui,
        message: 'Started a new chat.',
        session: { id: choice.sessionId, mode: choice.mode },
        canRetry: false
      };
      this.renderStatusBar();
      this.surface.refresh();
      this.surface.reload();
      this.log(`new chat: ${choice.sessionId}`);
    } catch (error) {
      this.reportError('new chat', error);
    }
  }

  async restart(): Promise<void> {
    this.restartCount = 0;
    await this.startForFolder('command');
  }

  async stop(): Promise<void> {
    this.generation += 1;
    await this.teardown();
    this.setUi({
      phase: 'stopped',
      message: 'DeepSeek Harness server is stopped.',
      folder: this.folder,
      canRetry: true
    });
  }

  async start(): Promise<void> {
    this.restartCount = 0;
    await this.startForFolder('command');
  }

  showLogs(): void {
    this.output.show(true);
  }

  openInBrowser(): void {
    const url = this.proxy?.url;
    if (!url) {
      void vscode.window.showWarningMessage('The DeepSeek Harness UI is not ready yet.');
      return;
    }
    void vscode.env.openExternal(vscode.Uri.parse(url));
  }

  openSettings(): void {
    void vscode.commands.executeCommand('workbench.action.openSettings', 'dsh');
  }

  async showStatusMenu(): Promise<void> {
    const ready = this.ui.phase === 'ready';
    const running = this.ui.phase === 'ready' || this.ui.phase === 'starting';
    const items: (vscode.QuickPickItem & { run: () => void | Promise<void> })[] = [
      { label: '$(comment-discussion) Open Chat', run: () => this.openChat() },
      { label: '$(add) New Chat', description: ready ? undefined : 'not ready', run: () => this.newChat() },
      {
        label: '$(refresh) Restart Server',
        run: () => this.restart()
      }
    ];
    if (running) {
      items.push({ label: '$(debug-stop) Stop Server', run: () => this.stop() });
    } else {
      items.push({ label: '$(play) Start Server', run: () => this.start() });
    }
    items.push(
      { label: '$(output) Show Logs', run: () => this.showLogs() },
      { label: '$(link-external) Open UI in Browser', description: ready ? undefined : 'not ready', run: () => this.openInBrowser() },
      { label: '$(gear) Settings', run: () => this.openSettings() }
    );
    const picked = await vscode.window.showQuickPick(items, {
      title: this.ui.message,
      placeHolder: this.statusPlaceholder()
    });
    if (picked) await picked.run();
  }

  // ── Lifecycle ───────────────────────────────────────────────────────────────

  private async startForFolder(reason: string): Promise<void> {
    if (reason !== 'restart') this.restartCount = 0;
    this.appTitle = '';
    this.iframeLoaded = false;
    const generation = ++this.generation;
    this.stopHealthChecks();
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
    await this.teardown();

    if (this.disposed || generation !== this.generation) return;
    const config = this.readConfig();
    const folder = firstWorkspaceFolder(vscode.workspace.workspaceFolders);
    this.folder = folder;

    if (!folder) {
      this.log('no workspace folder is open');
      this.setUi(idleState());
      return;
    }
    if (vscode.env.remoteName) {
      this.log(`remote window detected (${vscode.env.remoteName}); the embedded UI is local-only`);
      this.setUi({
        phase: 'error',
        message:
          'The embedded DeepSeek Harness UI currently supports local desktop VS Code only. ' +
          'Open this folder in a local window.',
        detail: `Remote: ${vscode.env.remoteName}`,
        folder,
        canRetry: false
      });
      return;
    }
    if (!config.autoStart && reason === 'activation') {
      this.log('autoStart is disabled');
      this.setUi({
        phase: 'stopped',
        message: 'Automatic start is disabled. Run "DeepSeek Harness: Start Server" to start.',
        folder,
        canRetry: true
      });
      return;
    }

    try {
      const dsh = resolveDshCommand(config.path);
      let port = config.port;
      if (port > 0 && !(await isPortFree(port))) {
        this.log(`configured port ${port} is busy; letting the OS choose`);
        port = 0;
      }
      const args = buildWebArgs(config.args, port);

      this.setUi({
        phase: 'starting',
        message: 'Starting dsh web…',
        folder,
        canRetry: false
      });

      const server = new DshServer({
        dsh,
        args,
        cwd: folder,
        log: (line) => this.log(`server: ${line}`),
        onState: (state) => this.onServerState(generation, state)
      });
      this.server = server;

      const info = await server.start();
      if (this.disposed || generation !== this.generation) {
        await server.stop();
        return;
      }
      this.log(`server ready on ${info.baseUrl}`);

      const api = new DshApi(info.baseUrl, info.cookie, (line) => this.log(`api: ${line}`));
      this.api = api;

      this.setUi({
        phase: 'starting',
        message: 'Choosing this folder’s chat…',
        folder,
        serverPort: info.port,
        canRetry: false
      });

      let choice: SessionChoice | undefined;
      try {
        choice = await resolveSessionForFolder(api, folder, {
          reuse: config.reuseSession,
          log: (line) => this.log(`session: ${line}`)
        });
      } catch (error) {
        // The UI can still open and the user can pick a chat manually.
        this.log(`session selection failed: ${describeError(error)}`);
      }
      if (this.disposed || generation !== this.generation) return;
      this.choice = choice;

      const preferredPort = this.context.workspaceState.get<number>('dsh.proxyPort', 0) ?? 0;
      const proxy = new DshProxy({
        upstream: new URL(info.baseUrl),
        cookie: info.cookie,
        preferredPort,
        secret: this.proxySecret,
        seedSessionId: () => this.choice?.sessionId,
        log: (line) => this.log(`proxy: ${line}`)
      });
      this.proxy = proxy;
      const address = await proxy.start();
      await this.context.workspaceState.update('dsh.proxyPort', address.port);
      if (this.disposed || generation !== this.generation) {
        await proxy.stop();
        return;
      }

      this.healthFailures = 0;
      this.readyAt = Date.now();
      const baseMessage =
        choice?.mode === 'resume'
          ? `Resumed this folder’s latest chat${choice.title ? `: ${choice.title}` : ''}.`
          : 'Started a new chat for this folder.';
      const message = choice?.skippedLive
        ? `${baseMessage} The newest chat is live in another DSH process, so it could not be resumed here.`
        : baseMessage;
      if (choice?.skippedLive) {
        this.log('newest chat is live elsewhere; using a new chat to keep this session writable');
        vscode.window.setStatusBarMessage(
          'DeepSeek Harness: the newest chat is running in another DSH process; started a new chat.',
          8000
        );
      }
      this.setUi({
        phase: 'ready',
        message,
        folder,
        serverPort: info.port,
        uiPort: address.port,
        session: choice
          ? { id: choice.sessionId, mode: choice.mode, title: choice.title }
          : undefined,
        // A fresh query makes the surface reload the iframe after a restart
        // instead of leaving a dead 502 page on screen.
        url: proxy.url ? `${proxy.url}?r=${Date.now()}` : undefined,
        canRetry: false
      });
      this.startHealthChecks();
    } catch (error) {
      if (this.disposed || generation !== this.generation) return;
      const detail = this.describeFailure(error);
      this.log(`startup failed: ${detail}`);
      this.setUi({
        phase: 'error',
        message: 'DeepSeek Harness could not start.',
        detail,
        folder,
        canRetry: true
      });
      await this.teardown();
    }
  }

  private onServerState(generation: number, state: DshServerState): void {
    if (this.disposed || generation !== this.generation) return;
    if (state.status === 'failed' && state.exit) {
      const uptime = state.exit.durationMs;
      this.log(`server exited after ${Math.round(uptime / 1000)}s (${state.error ?? 'no detail'})`);
      this.handleCrash();
    }
  }

  private handleCrash(): void {
    if (this.disposed) return;
    // A crash report plus a failed health probe must not schedule two restarts.
    if (this.ui.phase !== 'ready' && this.restartTimer) return;
    const config = this.readConfig();
    if (this.restartCount >= config.maxRestarts) {
      this.setUi({
        phase: 'error',
        message: `dsh web stopped ${config.maxRestarts + 1} times and will not be restarted automatically.`,
        detail: this.server?.stderrTail || undefined,
        folder: this.folder,
        canRetry: true
      });
      return;
    }
    this.restartCount += 1;
    this.setUi({
      phase: 'starting',
      message: `dsh web stopped unexpectedly; restarting (${this.restartCount}/${config.maxRestarts})…`,
      folder: this.folder,
      canRetry: true
    });
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      void this.startForFolder('restart');
    }, 1000 * this.restartCount);
  }

  private startHealthChecks(): void {
    this.stopHealthChecks();
    this.healthTimer = setInterval(() => {
      void this.checkHealth();
    }, HEALTH_INTERVAL_MS);
    this.healthTimer.unref?.();
  }

  private stopHealthChecks(): void {
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = undefined;
    }
  }

  private async checkHealth(): Promise<void> {
    if (this.ui.phase !== 'ready' || !this.server) return;
    const ok = await this.server.checkHealth();
    if (this.ui.phase !== 'ready') return;
    if (ok) {
      this.healthFailures = 0;
      // Only a stable run clears the crash budget; otherwise a server that
      // dies shortly after every start would restart forever.
      if (this.restartCount > 0 && this.readyAt > 0 && Date.now() - this.readyAt >= 60_000) {
        this.restartCount = 0;
      }
      return;
    }
    this.healthFailures += 1;
    this.log(`health check failed (${this.healthFailures}/${HEALTH_FAILURES_BEFORE_RESTART})`);
    if (this.healthFailures >= HEALTH_FAILURES_BEFORE_RESTART) {
      this.healthFailures = 0;
      this.handleCrash();
    }
  }

  private async teardown(): Promise<void> {
    this.stopHealthChecks();
    this.readyAt = 0;
    const proxy = this.proxy;
    const server = this.server;
    this.proxy = undefined;
    this.server = undefined;
    this.api = undefined;
    this.choice = undefined;
    if (proxy) {
      try {
        await proxy.stop();
      } catch (error) {
        this.log(`proxy stop failed: ${describeError(error)}`);
      }
    }
    if (server) {
      try {
        await server.stop();
      } catch (error) {
        this.log(`server stop failed: ${describeError(error)}`);
      }
    }
  }

  // ── Notifications and status ────────────────────────────────────────────────

  private installListeners(): void {
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        const next = firstWorkspaceFolder(vscode.workspace.workspaceFolders);
        if (
          next &&
          this.folder &&
          samePath(next, this.folder) &&
          (this.ui.phase === 'ready' || this.ui.phase === 'starting')
        ) {
          return;
        }
        void this.startForFolder('workspace');
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        // autoOpenChat only affects the next activation; everything else
        // changes how the server or the chat selection is produced.
        const restartKeys = ['path', 'args', 'port', 'autoStart', 'reuseSession', 'maxRestarts'];
        if (!restartKeys.some((key) => event.affectsConfiguration(`dsh.${key}`))) return;
        clearTimeout(this.configTimer);
        this.configTimer = setTimeout(() => this.onConfigurationChanged(), 600);
      })
    );
  }

  private onConfigurationChanged(): void {
    if (this.disposed) return;
    const config = this.readConfig();
    this.log('configuration changed');
    if (!config.autoStart && (this.ui.phase === 'ready' || this.ui.phase === 'starting')) {
      void this.stop();
      return;
    }
    if (!config.autoStart && this.ui.phase === 'stopped') return;
    void this.startForFolder('configuration');
  }

  private onWebviewMessage(message: unknown): void {
    if (!message || typeof message !== 'object') return;
    const type = (message as { type?: unknown }).type;
    if (type === 'ready') {
      this.surface.refresh();
      return;
    }
    if (type === 'retry') {
      void this.restart();
      return;
    }
    if (type === 'logs') {
      this.showLogs();
      return;
    }
    if (type === 'iframe-loaded') {
      this.iframeLoaded = true;
      this.log('embedded UI iframe loaded');
      return;
    }
    if (type === 'app-message') {
      const app = message as { kind?: unknown; title?: unknown };
      const title = typeof app.title === 'string' ? app.title : '';
      if (title && title !== this.appTitle) {
        this.appTitle = title;
        this.log(`embedded UI title: ${title}`);
      }
      return;
    }
  }

  /** Hidden support command used by the integration test and bug reports. */
  diagnostics(): Record<string, unknown> {
    return {
      version: this.context.extension.packageJSON.version,
      phase: this.ui.phase,
      message: this.ui.message,
      folder: this.folder,
      serverPort: this.ui.serverPort,
      uiPort: this.ui.uiPort,
      sessionId: this.ui.session?.id,
      sessionMode: this.ui.session?.mode,
      appTitle: this.appTitle,
      iframeLoaded: this.iframeLoaded,
      restartCount: this.restartCount,
      remote: vscode.env.remoteName ?? null
    };
  }

  private setUi(state: UiState): void {
    this.ui = state;
    this.renderStatusBar();
    this.surface.refresh();
  }

  private renderStatusBar(): void {
    const phase = this.ui.phase;
    const icon =
      phase === 'ready'
        ? '$(pass-filled)'
        : phase === 'starting'
          ? '$(sync~spin)'
          : phase === 'error'
            ? '$(error)'
            : phase === 'stopped'
              ? '$(debug-disconnect)'
              : '$(circle-outline)';
    this.statusBar.text = `${icon} DSH`;
    this.statusBar.backgroundColor =
      phase === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
    const tooltip = new vscode.MarkdownString();
    tooltip.appendMarkdown('**DeepSeek Harness** — ');
    tooltip.appendText(this.ui.message);
    if (this.folder) {
      tooltip.appendMarkdown('\n\nFolder: ');
      tooltip.appendText(this.folder);
    }
    if (this.ui.serverPort) tooltip.appendMarkdown(`\n\nServer port: \`${this.ui.serverPort}\``);
    if (this.ui.uiPort) tooltip.appendMarkdown(`\n\nUI port: \`${this.ui.uiPort}\``);
    if (this.ui.session) {
      tooltip.appendMarkdown('\n\nChat: ');
      tooltip.appendText(this.ui.session.id);
    }
    tooltip.appendMarkdown('\n\nClick for the server menu.');
    this.statusBar.tooltip = tooltip;
  }

  private statusPlaceholder(): string {
    return this.ui.message;
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────

  private readConfig(): ExtensionConfig {
    const config = vscode.workspace.getConfiguration('dsh');
    return {
      path: config.get<string>('path', 'dsh'),
      args: config.get<string[]>('args', ['web', '--no-open']),
      port: config.get<number>('port', 0),
      autoStart: config.get<boolean>('autoStart', true),
      reuseSession: config.get<boolean>('reuseSession', true),
      autoOpenChat: config.get<boolean>('autoOpenChat', false),
      maxRestarts: config.get<number>('maxRestarts', 3)
    };
  }

  private describeFailure(error: unknown): string {
    if (error instanceof DshError) return `[${error.code}] ${error.message}`;
    const base = describeError(error);
    const stderr = this.server?.stderrTail?.trim();
    return stderr ? `${base}\n\n${stderr}` : base;
  }

  private reportError(action: string, error: unknown): void {
    const message = this.describeFailure(error);
    this.log(`${action} failed: ${message}`);
    void vscode.window.showErrorMessage(`DeepSeek Harness: ${action} failed. ${describeError(error)}`);
  }

  private log(line: string): void {
    this.output.appendLine(`[${new Date().toISOString()}] ${line}`);
  }

  /** Synchronous teardown for `deactivate`. */
  deactivateNow(): void {
    this.disposed = true;
    this.generation += 1;
    clearTimeout(this.restartTimer);
    clearTimeout(this.configTimer);
    this.stopHealthChecks();
    const proxy = this.proxy;
    try {
      this.server?.killNow();
    } catch {
      /* already gone */
    }
    this.server = undefined;
    this.proxy = undefined;
    this.api = undefined;
    if (proxy) void proxy.stop().catch(() => {});
  }

  dispose(): void {
    this.deactivateNow();
    this.surface.dispose();
    this.statusBar.dispose();
    this.output.dispose();
    for (const disposable of this.disposables) {
      try {
        disposable.dispose();
      } catch {
        /* ignore */
      }
    }
    this.disposables.length = 0;
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeArg(arg: string): string {
  return /^[A-Za-z0-9_.:/=+-]+$/.test(arg) ? arg : JSON.stringify(arg);
}
