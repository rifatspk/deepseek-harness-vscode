'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const test = require('node:test');
const { DshProxy, injectSessionSeed } = require('../out/proxy');

const SECRET = 'proxy-test-secret-0123456789';

async function startUpstream() {
  const state = { requests: [], upgrades: [] };
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const url = new URL(request.url, 'http://upstream');
      const record = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8')
      };
      state.requests.push(record);

      if (url.pathname === '/') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        response.end('<!doctype html><html><head><title>fake</title></head><body>fake app</body></html>');
        return;
      }
      if (url.pathname === '/asset.js') {
        response.writeHead(200, { 'content-type': 'text/javascript' });
        response.end('console.log(1);');
        return;
      }
      if (url.pathname === '/redirect') {
        response.writeHead(302, {
          location: `http://127.0.0.1:${server.address().port}/next`,
          'content-type': 'text/plain'
        });
        response.end('go');
        return;
      }
      if (url.pathname === '/api/echo') {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, received: record }));
        return;
      }
      response.writeHead(404, { 'content-type': 'text/plain' });
      response.end('nope');
    });
  });

  server.on('upgrade', (request, socket) => {
    state.upgrades.push({ url: request.url, headers: request.headers });
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: fake\r\n\r\n'
    );
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => {});
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, state, port, origin: `http://127.0.0.1:${port}` };
}

async function startProxy(upstream, seed, log = () => {}) {
  const proxy = new DshProxy({
    upstream: new URL(upstream.origin),
    cookie: 'dsh-auth-test=abc123',
    preferredPort: 0,
    secret: SECRET,
    seedSessionId: () => seed.value,
    log
  });
  const address = await proxy.start();
  return { proxy, address };
}

async function closeServer(server) {
  await new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    const timer = setTimeout(resolve, 1000);
    timer.unref?.();
  });
}

function socketReader(socket) {
  let buffer = '';
  const waiters = [];
  const pump = () => {
    for (const waiter of [...waiters]) {
      if (!waiter.predicate(buffer)) continue;
      const index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
      clearTimeout(waiter.timer);
      waiter.resolve(buffer);
    }
  };
  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    pump();
  });
  socket.on('error', (error) => {
    for (const waiter of [...waiters]) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    waiters.length = 0;
  });
  return {
    waitFor(predicate, timeoutMs = 5000) {
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            reject(new Error(`timed out waiting for socket data; buffer=${JSON.stringify(buffer)}`));
          }, timeoutMs)
        };
        waiters.push(waiter);
        pump();
      });
    }
  };
}

test('proxy serves the app under its secret path and injects the session seed', async () => {
  const upstream = await startUpstream();
  const seed = { value: 'session-123' };
  const { proxy } = await startProxy(upstream, seed);
  try {
    assert.match(proxy.url, new RegExp(`^http://127\\.0\\.0\\.1:\\d+/${SECRET}/$`));

    const index = await fetch(proxy.url);
    const html = await index.text();
    assert.equal(index.status, 200);
    assert.ok(html.includes('data-dsh-vscode-seed="1"'));
    assert.ok(html.includes('"session-123"'));
    assert.ok(html.indexOf('data-dsh-vscode-seed') < html.indexOf('<body>'));

    const root = upstream.state.requests.find((request) => request.url === '/');
    assert.equal(root.headers.cookie, 'dsh-auth-test=abc123');
    assert.equal(root.headers.host, `127.0.0.1:${upstream.port}`);
    assert.equal(root.headers.origin, upstream.origin);
    assert.equal(root.headers['accept-encoding'], 'identity');

    seed.value = undefined;
    const second = await fetch(`${proxy.url}?fresh=1`);
    assert.equal(second.status, 200);
    assert.ok(!(await second.text()).includes('data-dsh-vscode-seed'));
  } finally {
    await proxy.stop();
    await closeServer(upstream.server);
  }
});

test('proxy forwards assets, JSON POSTs, and rewrites absolute redirects', async () => {
  const upstream = await startUpstream();
  const seed = { value: 'session-123' };
  const { proxy } = await startProxy(upstream, seed);
  try {
    const asset = await fetch(`${proxy.url}asset.js`);
    assert.equal(await asset.text(), 'console.log(1);');

    const echo = await fetch(`${proxy.url}api/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client': 'test' },
      body: JSON.stringify({ hello: 'world' })
    });
    assert.equal(echo.status, 200);
    const echoed = await echo.json();
    assert.equal(echoed.received.body, '{"hello":"world"}');
    assert.equal(echoed.received.headers['x-client'], 'test');
    assert.equal(echoed.received.headers.cookie, 'dsh-auth-test=abc123');

    const redirect = await fetch(`${proxy.url}redirect`, { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(
      redirect.headers.get('location'),
      `${proxy.origin}/${SECRET}/next`
    );
    await redirect.body?.cancel();
  } finally {
    await proxy.stop();
    await closeServer(upstream.server);
  }
});

test('proxy rejects unknown paths and requests without the secret capability', async () => {
  const upstream = await startUpstream();
  const { proxy } = await startProxy(upstream, { value: 'x' });
  try {
    const missing = await fetch(`${proxy.origin}/not-the-secret/`);
    assert.equal(missing.status, 404);

    const wrongHost = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: new URL(proxy.url).port,
          path: new URL(proxy.url).pathname,
          headers: { host: 'evil.example' }
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        }
      );
      request.on('error', reject);
      request.end();
    });
    assert.equal(wrongHost, 403);

    const crossSite = await fetch(`${proxy.url}api/echo`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://evil.example',
        'sec-fetch-site': 'cross-site'
      },
      body: '{}'
    });
    assert.equal(crossSite.status, 403);
    await crossSite.body?.cancel();

    const navigation = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: new URL(proxy.url).port,
          path: new URL(proxy.url).pathname,
          headers: {
            host: `127.0.0.1:${new URL(proxy.url).port}`,
            accept: 'text/html',
            'sec-fetch-mode': 'navigate',
            'sec-fetch-site': 'cross-site'
          }
        },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk) => {
            body += chunk;
          });
          response.on('end', () => resolve({ status: response.statusCode, body }));
        }
      );
      request.on('error', reject);
      request.end();
    });
    assert.equal(navigation.status, 200);
    assert.ok(navigation.body.includes('data-dsh-vscode-seed'));

    const health = await fetch(`${proxy.url}__dsh_vscode__/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
  } finally {
    await proxy.stop();
    await closeServer(upstream.server);
  }
});

test('proxy tunnels the WebSocket mux with the signed cookie and upstream origin', async () => {
  const upstream = await startUpstream();
  const { proxy, address } = await startProxy(upstream, { value: 'session-123' });
  const socket = net.connect(address.port, '127.0.0.1');
  const reader = socketReader(socket);
  try {
    const basePath = new URL(proxy.url).pathname;
    socket.write(
      [
        `GET ${basePath}api/remote.mux HTTP/1.1`,
        `Host: 127.0.0.1:${address.port}`,
        `Origin: http://127.0.0.1:${address.port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
        '',
        ''
      ].join('\r\n')
    );

    const handshake = await reader.waitFor((buffer) => buffer.includes('\r\n\r\n'));
    assert.match(handshake, /^HTTP\/1\.1 101/);

    const upgrade = upstream.state.upgrades[0];
    assert.ok(upgrade, 'upstream did not receive the upgrade');
    assert.equal(upgrade.url, '/api/remote.mux');
    assert.equal(upgrade.headers.cookie, 'dsh-auth-test=abc123');
    assert.equal(upgrade.headers.host, `127.0.0.1:${upstream.port}`);
    assert.equal(upgrade.headers.origin, upstream.origin);

    socket.write('ping-pong');
    const echo = await reader.waitFor((buffer) => buffer.includes('ping-pong'));
    assert.ok(echo.includes('ping-pong'));
  } finally {
    socket.destroy();
    await proxy.stop();
    await closeServer(upstream.server);
  }
});

test('injectSessionSeed escapes the identity and only seeds the app document', () => {
  const html = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
  const injected = injectSessionSeed(html, 'session-"quoted"');
  assert.ok(injected.includes('data-dsh-vscode-seed="1"'));
  assert.ok(injected.includes('data-dsh-vscode-bridge="1"'));
  assert.ok(injected.includes('session-\\"quoted\\"'));
  const withoutSession = injectSessionSeed(html, undefined);
  assert.ok(withoutSession.includes('data-dsh-vscode-bridge="1"'));
  assert.equal(withoutSession.includes('data-dsh-vscode-seed'), false);
  assert.equal(
    injectSessionSeed('<html><body>x</body></html>', 'session-a').startsWith('<script'),
    true
  );
});

