import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { UiState } from './state';

export interface SurfaceHost {
  getState(): UiState;
  onMessage(message: unknown): void;
}

/**
 * The two places the embedded dsh UI is rendered: the activity-bar sidebar and
 * an optional editor tab. Both load the same local proxy URL in an iframe, so
 * the UI stays inside VS Code and never opens a browser.
 */
export class ChatSurface implements vscode.Disposable {
  private view?: vscode.WebviewView;
  private panel?: vscode.WebviewPanel;
  private readonly context: vscode.ExtensionContext;
  private readonly host: SurfaceHost;

  constructor(context: vscode.ExtensionContext, host: SurfaceHost) {
    this.context = context;
    this.host = host;
  }

  /** Called by VS Code when the activity-bar view becomes visible. */
  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    view.webview.html = renderHtml();
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
    view.webview.onDidReceiveMessage((message) => this.host.onMessage(message));
    this.push(view.webview);
  }

  /** Open (or reveal) the wide editor-tab surface. */
  openPanel(): void {
    if (this.panel) {
      this.panel.reveal(undefined, false);
      this.push(this.panel.webview);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      'dsh.chat',
      'DeepSeek Harness',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true }
    );
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    this.panel = panel;
    panel.webview.html = renderHtml();
    panel.webview.onDidReceiveMessage((message) => this.host.onMessage(message));
    panel.onDidDispose(() => {
      if (this.panel === panel) this.panel = undefined;
    });
    this.push(panel.webview);
  }

  /** Replace the iframe target when the extension starts a new chat. */
  reload(): void {
    this.post({ type: 'reload' });
  }

  /** Push current state to every live surface. */
  refresh(): void {
    this.post({ type: 'state', state: this.host.getState() });
  }

  private push(webview: vscode.Webview): void {
    void webview.postMessage({ type: 'state', state: this.host.getState() });
  }

  private post(message: unknown): void {
    if (this.view) void this.view.webview.postMessage(message);
    if (this.panel) void this.panel.webview.postMessage(message);
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
    this.view = undefined;
  }
}

function renderHtml(): string {
  const nonce = randomBytes(16).toString('hex');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-src *; img-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root {
    color-scheme: light dark;
    --surface: var(--vscode-editor-background, #1e1e1e);
    --foreground: var(--vscode-foreground, #cccccc);
    --muted: var(--vscode-descriptionForeground, #9d9d9d);
    --accent: var(--vscode-button-background, #0e639c);
    --accent-fg: var(--vscode-button-foreground, #ffffff);
    --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.35));
    --error: var(--vscode-errorForeground, #f48771);
  }
  html, body { height: 100%; margin: 0; padding: 0; background: var(--surface); color: var(--foreground); }
  body { font-family: var(--vscode-font-family, "Segoe UI", sans-serif); font-size: var(--vscode-font-size, 13px); overflow: hidden; }
  #frame { border: 0; width: 100%; height: 100%; display: block; background: var(--surface); }
  #frame[hidden] { display: none; }
  #overlay {
    position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
    padding: 24px; box-sizing: border-box; background: var(--surface);
  }
  #overlay[hidden] { display: none; }
  .card { max-width: 560px; width: 100%; text-align: center; }
  .spinner {
    width: 22px; height: 22px; margin: 0 auto 14px; border-radius: 50%;
    border: 2px solid var(--border); border-top-color: var(--accent);
    animation: spin 0.9s linear infinite;
  }
  .spinner[hidden] { display: none; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .glyph { font-size: 30px; line-height: 1; margin-bottom: 12px; }
  h1 { font-size: 1.05em; font-weight: 600; margin: 0 0 8px; }
  p { margin: 0 0 8px; color: var(--muted); line-height: 1.5; white-space: pre-wrap; word-break: break-word; }
  #detail {
    margin: 12px 0 0; padding: 10px 12px; text-align: left; max-height: 220px; overflow: auto;
    border: 1px solid var(--border); border-radius: 6px; background: rgba(128,128,128,0.08);
    font-family: var(--vscode-editor-font-family, monospace); font-size: 11px;
    color: var(--muted); white-space: pre-wrap;
  }
  #detail:empty, #detail[hidden] { display: none; }
  #actions { margin-top: 16px; display: flex; gap: 8px; justify-content: center; flex-wrap: wrap; }
  #actions[hidden] { display: none; }
  button {
    border: 1px solid transparent; border-radius: 4px; padding: 6px 14px; cursor: pointer;
    background: var(--vscode-button-secondaryBackground, #3a3d41);
    color: var(--vscode-button-secondaryForeground, #cccccc); font: inherit;
  }
  button.primary { background: var(--accent); color: var(--accent-fg); }
  button:hover { filter: brightness(1.12); }
  .error-title { color: var(--error); }
  .folder { font-size: 0.92em; color: var(--muted); word-break: break-all; }
</style>
</head>
<body>
  <iframe id="frame" hidden src="about:blank"
    allow="clipboard-read; clipboard-write; microphone; autoplay"
    sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-popups allow-modals"></iframe>
  <div id="overlay">
    <div class="card">
      <div id="spinner" class="spinner"></div>
      <div id="glyph" class="glyph" hidden>!</div>
      <h1 id="title">DeepSeek Harness</h1>
      <p id="message">Startingâ€¦</p>
      <p id="folder" class="folder"></p>
      <pre id="detail" hidden></pre>
      <div id="actions" hidden>
        <button id="retry" class="primary">Retry</button>
        <button id="logs">Show Logs</button>
      </div>
    </div>
  </div>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const frame = document.getElementById('frame');
  const overlay = document.getElementById('overlay');
  const spinner = document.getElementById('spinner');
  const glyph = document.getElementById('glyph');
  const title = document.getElementById('title');
  const message = document.getElementById('message');
  const folder = document.getElementById('folder');
  const detail = document.getElementById('detail');
  const actions = document.getElementById('actions');
  let state = undefined;

  function applyState(next) {
    if (!next || typeof next !== 'object') return;
    state = next;
    const phase = String(next.phase || 'idle');
    const ready = phase === 'ready' && typeof next.url === 'string' && next.url.length > 0;

    message.textContent = String(next.message || '');
    folder.textContent = next.folder ? next.folder : '';
    detail.textContent = next.detail ? String(next.detail) : '';
    detail.hidden = !next.detail;
    actions.hidden = !next.canRetry;
    title.classList.toggle('error-title', phase === 'error');
    spinner.hidden = phase !== 'starting';
    glyph.hidden = !(phase === 'error' || phase === 'stopped');
    glyph.textContent = phase === 'error' ? '!' : 'i';

    if (ready) {
      overlay.hidden = true;
      if (frame.dataset.src !== next.url) {
        frame.dataset.src = next.url;
        frame.src = next.url;
      }
      frame.hidden = false;
    } else {
      overlay.hidden = false;
      frame.hidden = true;
      frame.dataset.src = '';
      frame.src = 'about:blank';
    }
  }

  function reload() {
    if (!state || state.phase !== 'ready' || typeof state.url !== 'string') return;
    const separator = state.url.includes('?') ? '&' : '?';
    frame.dataset.src = state.url;
    frame.src = state.url + separator + 'reload=' + Date.now();
    frame.hidden = false;
    overlay.hidden = true;
  }

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || typeof data !== 'object') return;
    if (data.type === 'state') applyState(data.state);
    else if (data.type === 'reload') reload();
    else if (data.vscode === 1 && typeof data.type === 'string' && data.type.indexOf('dsh-vscode-') === 0) {
      vscode.postMessage({
        type: 'app-message',
        kind: data.type,
        title: typeof data.title === 'string' ? data.title : undefined,
        href: typeof data.href === 'string' ? data.href : undefined
      });
    }
  });

  frame.addEventListener('load', () => {
    if (frame.dataset.src) vscode.postMessage({ type: 'iframe-loaded' });
  });

  document.getElementById('retry').addEventListener('click', () => vscode.postMessage({ type: 'retry' }));
  document.getElementById('logs').addEventListener('click', () => vscode.postMessage({ type: 'logs' }));

  vscode.postMessage({ type: 'ready' });
</script>
</body>
</html>`;
}

