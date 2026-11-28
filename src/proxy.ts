import * as http from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';

export interface DshProxyOptions {
  /** Loopback origin of the `dsh web` listener, for example `http://127.0.0.1:59769`. */
  upstream: URL;
  /** Signed browser-session cookie minted from the launch token (`name=value`). */
  cookie: string;
  /** Preferred loopback port; `0` asks the OS for a free one. */
  preferredPort: number;
  /**
   * Random URL path segment the app is served under. Only the webview knows it,
   * so no other local page or process can guess its way into the proxy.
   */
  secret: string;
  /** Session the embedded app should open, read fresh on every index request. */
  seedSessionId: () => string | undefined;
  log: (line: string) => void;
}

export interface DshProxyAddress {
  port: number;
  origin: string;
}

/**
 * Local reverse proxy that makes the `dsh web` UI embeddable.
 *
 * The upstream server authenticates browsers with a `SameSite=Strict` cookie,
 * which a cross-site VS Code webview iframe can never send, and its API rejects
 * cross-site requests. This proxy runs inside the extension host, attaches the
 * minted cookie itself, and forwards the app's relative HTTP and WebSocket
 * traffic so the iframe sees one plain same-origin application.
 *
 * It also injects the per-folder Session choice into `localStorage` before the
 * app boots, which is the only way the dsh UI accepts an initial session.
 */
export class DshProxy {
  private server?: http.Server;
  private upstream: URL;
  private cookie: string;
  private port = 0;
  private readonly basePath: string;
  private readonly sockets = new Set<net.Socket>();
  private stopping = false;

  constructor(private readonly options: DshProxyOptions) {
    this.upstream = options.upstream;
    this.cookie = options.cookie;
    const secret = String(options.secret ?? '').replace(/[^A-Za-z0-9_-]/g, '');
    if (secret.length < 16) throw new Error('the DSH proxy secret must contain at least 16 URL-safe characters');
    this.basePath = `/${secret}/`;
  }

  get origin(): string | undefined {
    return this.port > 0 ? proxyOrigin(this.port) : undefined;
  }

  /** Full URL the webview iframe loads (includes the private path segment). */
  get url(): string | undefined {
    return this.port > 0 ? `${proxyOrigin(this.port)}${this.basePath}` : undefined;
  }

  /** Point the proxy at a restarted server without restarting the listener. */
  update(upstream: URL, cookie: string): void {
    this.upstream = upstream;
    this.cookie = cookie;
  }

  async start(): Promise<DshProxyAddress> {
    if (this.server) throw new Error('the DSH proxy is already listening');
    this.stopping = false;
    const server = http.createServer((request, response) => this.handleHttp(request, response));
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    server.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket, head));
    server.on('clientError', (_error, socket) => {
      try {
        socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      } catch {
        /* already closed */
      }
    });
    this.server = server;

    const port = await listenOnLoopback(server, this.options.preferredPort);
    this.port = port;
    this.options.log(`proxy listening on ${proxyOrigin(port)} -> ${this.upstream.origin}`);
    return { port, origin: proxyOrigin(port) };
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        /* already closed */
      }
    }
    this.sockets.clear();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      // HTTP keep-alive and upgraded sockets are not always counted by
      // close(); end them explicitly so VS Code window shutdown stays prompt.
      (server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      const timer = setTimeout(resolve, 2000);
      timer.unref?.();
    });
  }

  // ── HTTP ────────────────────────────────────────────────────────────────────

  private handleHttp(request: http.IncomingMessage, response: http.ServerResponse): void {
    if (this.stopping) {
      respondText(response, 503, 'The DSH proxy is shutting down.');
      return;
    }
    const pathname = safePathname(request.url);
    if (pathname === this.basePath.slice(0, -1)) {
      response.writeHead(308, { location: this.basePath });
      response.end();
      return;
    }
    if (!pathname.startsWith(this.basePath)) {
      respondText(response, 404, 'Not found.');
      return;
    }
    const isNavigation =
      request.headers['sec-fetch-mode'] === 'navigate' ||
      request.headers['sec-fetch-dest'] === 'document' ||
      request.headers['sec-fetch-dest'] === 'iframe';
    if (!this.isTrustedBrowserRequest(request, isNavigation)) {
      respondText(response, 403, 'The DSH proxy only serves the VS Code webview.');
      return;
    }

    const relative = pathname.slice(this.basePath.length - 1);
    if (relative === '/__dsh_vscode__/health') {
      respondJson(response, 200, { ok: true, upstream: this.upstream.origin });
      return;
    }

    const headers = this.forwardHeaders(request);
    const upstreamPath = this.upstreamPath(request.url);
    let upstreamRequest: http.ClientRequest;
    try {
      upstreamRequest = http.request(
        {
          protocol: this.upstream.protocol,
          hostname: this.upstream.hostname,
          port: this.upstream.port,
          method: request.method,
          path: upstreamPath,
          headers
        },
        (upstreamResponse) => this.handleUpstreamResponse(request, response, upstreamResponse)
      );
    } catch (error) {
      this.options.log(`proxy request failed: ${errorMessage(error)}`);
      respondText(response, 502, 'Could not reach the dsh web server.');
      return;
    }

    upstreamRequest.on('error', (error) => {
      if (!response.headersSent) {
        this.options.log(`proxy upstream error: ${errorMessage(error)}`);
        respondText(response, 502, 'The dsh web server is not reachable.');
      } else {
        response.destroy();
      }
    });
    request.on('aborted', () => upstreamRequest.destroy());
    request.pipe(upstreamRequest);
  }

  private handleUpstreamResponse(
    request: http.IncomingMessage,
    response: http.ServerResponse,
    upstream: http.IncomingMessage
  ): void {
    const status = upstream.statusCode ?? 502;
    const headers: http.OutgoingHttpHeaders = { ...upstream.headers };
    delete headers['set-cookie'];
    delete headers['content-length'];
    delete headers['content-encoding'];
    delete headers['transfer-encoding'];
    delete headers.connection;
    delete headers['keep-alive'];

    const location = headers.location;
    if (typeof location === 'string' && location.startsWith(this.upstream.origin)) {
      const rewritten = location.slice(this.upstream.origin.length);
      headers.location = `${proxyOrigin(this.port)}${this.basePath.slice(0, -1)}${rewritten}`;
    }

    const contentType = String(upstream.headers['content-type'] ?? '').toLowerCase();
    if (contentType.includes('text/html') && request.method !== 'HEAD' && this.isIndexRequest(request.url)) {
      void this.readHtmlAndSeed(upstream, status, headers, response);
      return;
    }

    response.writeHead(status, headers);
    if (request.method === 'HEAD') {
      upstream.resume();
      response.end();
      return;
    }
    upstream.pipe(response);
    upstream.on('error', () => response.destroy());
  }

  /** Buffer the index, inject the session seed, and send it uncompressed. */
  private async readHtmlAndSeed(
    upstream: http.IncomingMessage,
    status: number,
    headers: http.OutgoingHttpHeaders,
    response: http.ServerResponse
  ): Promise<void> {
    const limit = 8 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of upstream) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
        total += buffer.byteLength;
        if (total > limit) {
          this.options.log('proxy: HTML document exceeded the injection limit; refusing to serve it');
          respondText(response, 502, 'The dsh web UI document is unexpectedly large.');
          upstream.destroy();
          return;
        }
        chunks.push(buffer);
      }
    } catch (error) {
      if (!response.headersSent) respondText(response, 502, 'The dsh web UI document could not be read.');
      this.options.log(`proxy: HTML read failed: ${errorMessage(error)}`);
      return;
    }

    const html = Buffer.concat(chunks).toString('utf8');
    const seeded = injectSessionSeed(html, this.options.seedSessionId());
    const body = Buffer.from(seeded, 'utf8');
    headers['content-length'] = String(body.byteLength);
    headers['content-type'] = headers['content-type'] ?? 'text/html; charset=utf-8';
    response.writeHead(status, headers);
    response.end(body);
  }

  // ── WebSocket ───────────────────────────────────────────────────────────────

  private handleUpgrade(
    request: http.IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): void {
    if (this.stopping || !this.isTrustedBrowserRequest(request, false)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    const pathname = safePathname(request.url);
    const relative = pathname.startsWith(this.basePath)
      ? pathname.slice(this.basePath.length - 1)
      : '';
    if (!relative.startsWith('/api/')) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }

    const upstream = net.connect({
      host: this.upstream.hostname,
      port: Number(this.upstream.port)
    });
    this.sockets.add(upstream);
    upstream.on('close', () => this.sockets.delete(upstream));

    const handshake = this.buildUpgradeRequest(request, relative);
    const fail = (message: string) => {
      this.options.log(`proxy websocket failed: ${message}`);
      try {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      } catch {
        /* already closed */
      }
      upstream.destroy();
      socket.destroy();
    };

    upstream.once('error', (error) => fail(errorMessage(error)));
    upstream.once('connect', () => {
      upstream.write(handshake);
      if (head.length > 0) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
    });
    socket.on('error', () => upstream.destroy());
  }

  private buildUpgradeRequest(request: http.IncomingMessage, upstreamPath: string): string {
    const headers = request.headers;
    const lines = [
      `GET ${upstreamPath} HTTP/1.1`,
      `Host: ${this.upstream.host}`,
      `Origin: ${this.upstream.origin}`,
      `Cookie: ${this.cookie}`,
      'Upgrade: websocket',
      'Connection: Upgrade'
    ];
    for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
      const value = headers[name];
      if (typeof value === 'string' && value) lines.push(`${canonicalHeaderName(name)}: ${value}`);
    }
    const userAgent = headers['user-agent'];
    if (typeof userAgent === 'string' && userAgent) lines.push(`User-Agent: ${userAgent}`);
    return `${lines.join('\r\n')}\r\n\r\n`;
  }

  /** Strip the private path segment and preserve the query string. */
  private upstreamPath(rawUrl: string | undefined): string {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl ?? '/', 'http://127.0.0.1');
    } catch {
      return '/';
    }
    const relative = parsed.pathname.startsWith(this.basePath)
      ? parsed.pathname.slice(this.basePath.length - 1)
      : '/';
    return `${relative}${parsed.search}`;
  }

  /** The app shell (and only the shell) receives the session seed. */
  private isIndexRequest(rawUrl: string | undefined): boolean {
    try {
      const parsed = new URL(rawUrl ?? '/', 'http://127.0.0.1');
      const relative = parsed.pathname.startsWith(this.basePath)
        ? parsed.pathname.slice(this.basePath.length - 1)
        : '/';
      return relative === '/' || relative === '/index.html';
    } catch {
      return false;
    }
  }

  // ── Request policy ──────────────────────────────────────────────────────────

  /**
   * Only the embedded iframe may use this proxy. The Host check stops DNS
   * rebinding; the Fetch-Metadata/Origin checks stop a random local web page
   * from driving the authenticated proxy cross-site. Document navigations are
   * allowed because the private path segment is the capability: nothing else
   * can guess the URL the extension generated.
   */
  private isTrustedBrowserRequest(request: http.IncomingMessage, isNavigation: boolean): boolean {
    const host = String(request.headers.host ?? '').toLowerCase();
    const allowedHosts = [
      `127.0.0.1:${this.port}`,
      `localhost:${this.port}`,
      `[::1]:${this.port}`
    ];
    if (!allowedHosts.includes(host)) return false;
    if (isNavigation) return true;

    const site = request.headers['sec-fetch-site'];
    if (site === 'cross-site') return false;

    const origin = request.headers.origin;
    if (typeof origin === 'string' && origin.length > 0) {
      const allowedOrigins = [
        proxyOrigin(this.port),
        `http://localhost:${this.port}`
      ];
      return allowedOrigins.includes(origin);
    }
    return true;
  }

  private forwardHeaders(request: http.IncomingMessage): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = { ...request.headers };
    for (const name of [
      'cookie',
      'host',
      'origin',
      'referer',
      'sec-fetch-site',
      'sec-fetch-mode',
      'sec-fetch-dest',
      'sec-fetch-user',
      'accept-encoding',
      'connection',
      'keep-alive',
      'proxy-connection',
      'upgrade',
      'te',
      'trailer',
      'transfer-encoding'
    ]) {
      delete headers[name];
    }
    headers.host = this.upstream.host;
    headers.origin = this.upstream.origin;
    headers.cookie = this.cookie;
    headers['accept-encoding'] = 'identity';
    return headers;
  }
}

/**
 * Insert the session choice and a small UI bridge into the dsh app before its
 * bundles run.
 *
 * The dsh client persists the currently open session under
 * `localStorage["dsh.sessions.current"]` and restores it on boot. Seeding that
 * key here is the only supported way to open a particular session without an
 * in-app plugin. The bridge lets the VS Code webview know when the embedded
 * document actually booted, which is what the diagnostics command reports.
 */
export function injectSessionSeed(html: string, sessionId: string | undefined): string {
  const scripts: string[] = [];
  if (sessionId) {
    // JSON.stringify produces a JS string literal; escape `<` so an identity
    // can never close the injected script element.
    const literal = JSON.stringify(sessionId).replace(/</g, '\\u003c');
    scripts.push(
      '<script data-dsh-vscode-seed="1">(function(){try{localStorage.setItem(' +
        '"dsh.sessions.current",JSON.stringify({sessionId:' +
        literal +
        '}))}catch(e){}})();</script>'
    );
  }
  scripts.push(
    '<script data-dsh-vscode-bridge="1">(function(){' +
      "function post(kind,data){try{window.parent.postMessage(Object.assign({vscode:1,type:'dsh-vscode-'+kind},data||{}),'*')}catch(e){}}" +
      "var reported=0;function report(){if(reported)return;reported=1;post('app-ready',{title:document.title||'',href:String(location.href)})}" +
      "if(document.readyState==='complete'){setTimeout(report,400)}else{window.addEventListener('load',function(){setTimeout(report,600)},{once:true})}" +
      "var last='';var ticks=0;var timer=setInterval(function(){ticks+=1;if(document.title!==last){last=document.title;post('app-title',{title:last})}if(ticks>=30){clearInterval(timer)}},1000);" +
      '})();</script>'
  );
  const injected = scripts.join('');
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return `${html.slice(0, at)}${injected}${html.slice(at)}`;
  }
  return `${injected}${html}`;
}

function proxyOrigin(port: number): string {
  return `http://127.0.0.1:${port}`;
}

function safePathname(rawUrl: string | undefined): string {
  try {
    return new URL(rawUrl ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return '/';
  }
}

function canonicalHeaderName(name: string): string {
  return name
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : part))
    .join('-');
}

async function listenOnLoopback(server: http.Server, preferredPort: number): Promise<number> {
  const attempt = (port: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : port);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({ port, host: '127.0.0.1', exclusive: true });
    });

  try {
    return await attempt(preferredPort);
  } catch (error) {
    if (preferredPort !== 0 && (error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      return attempt(0);
    }
    throw error;
  }
}

function respondText(response: http.ServerResponse, status: number, text: string): void {
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store'
  });
  response.end(text);
}

function respondJson(response: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store'
  });
  response.end(body);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
