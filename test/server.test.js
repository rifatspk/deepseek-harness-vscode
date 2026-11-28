'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DshServer } = require('../out/server');

function writeFakeDsh(source) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-server-fake-'));
  const file = path.join(directory, 'fake-dsh.js');
  fs.writeFileSync(file, source, 'utf8');
  return { directory, file };
}

const GOOD_SCRIPT = `
const http = require('node:http');
const token = 'secret-token-42';
const portIndex = process.argv.indexOf('--port');
const requested = portIndex >= 0 ? Number(process.argv[portIndex + 1]) : 0;
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/' && url.searchParams.get('token') === token) {
    res.writeHead(303, {
      location: './',
      'set-cookie': 'dsh-auth-test=v1.fake; Max-Age=60; Path=/; HttpOnly; SameSite=Strict'
    });
    res.end();
    return;
  }
  const cookie = req.headers.cookie || '';
  if (req.method === 'GET' && url.pathname === '/' && cookie.includes('dsh-auth-test=v1.fake')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head></head><body>fake dsh</body></html>');
    return;
  }
  res.writeHead(401, { 'content-type': 'text/plain' });
  res.end('unauthorized');
});
server.listen(requested, '127.0.0.1', () => {
  console.log('dsh web: http://127.0.0.1:' + server.address().port + '/?token=' + token);
});
`;

function removeDirectory(directory) {
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

function makeServer(fake, options = {}) {
  return new DshServer({
    dsh: { file: process.execPath, kind: 'direct' },
    args: [fake.file, 'web', '--no-open', '--port', '0'],
    cwd: fake.directory,
    log: options.log ?? (() => {}),
    onState: options.onState,
    startupTimeoutMs: options.startupTimeoutMs
  });
}

test('server starts, exchanges the launch token, and reports health', async () => {
  const fake = writeFakeDsh(GOOD_SCRIPT);
  const logs = [];
  const states = [];
  const server = makeServer(fake, {
    log: (line) => logs.push(line),
    onState: (state) => states.push(state.status)
  });
  let baseUrl;
  try {
    const info = await server.start();
    baseUrl = info.baseUrl;
    assert.match(info.baseUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(info.port > 0);
    assert.equal(info.cookie, 'dsh-auth-test=v1.fake');
    assert.ok(info.authenticatedUrl.startsWith(info.baseUrl));
    assert.equal(await server.checkHealth(), true);
    assert.deepEqual(states, ['starting', 'ready']);

    const allLogs = logs.join('\n');
    assert.ok(allLogs.includes('startup URL received (launch token hidden)'));
    assert.equal(allLogs.includes('secret-token-42'), false, 'launch token leaked into logs');
  } finally {
    await server.stop();
    removeDirectory(fake.directory);
  }
  assert.equal(await server.checkHealth(), false);
  await assert.rejects(
    fetch(baseUrl + '/'),
    /fetch failed|ECONNREFUSED|connect|socket/i
  );
});

test('server surfaces stderr when the process exits before printing a URL', async () => {
  const fake = writeFakeDsh(`console.error('boom: profile is missing'); process.exit(3);`);
  const server = makeServer(fake);
  try {
    await assert.rejects(server.start(), (error) => {
      assert.match(error.message, /before it printed a startup URL/);
      assert.match(error.message, /boom: profile is missing/);
      return true;
    });
  } finally {
    await server.stop();
    removeDirectory(fake.directory);
  }
});

test('server rejects a token exchange that sets no cookie', async () => {
  const fake = writeFakeDsh(`
const http = require('node:http');
const server = http.createServer((req, res) => {
  res.writeHead(401, { 'content-type': 'text/plain' });
  res.end('unauthorized');
});
server.listen(0, '127.0.0.1', () => {
  console.log('dsh web: http://127.0.0.1:' + server.address().port + '/?token=wrong');
});
`);
  const server = makeServer(fake);
  try {
    await assert.rejects(server.start(), /rejected the launch token/i);
  } finally {
    await server.stop();
    removeDirectory(fake.directory);
  }
});

test('server rejects a non-loopback startup URL', async () => {
  const fake = writeFakeDsh(`
console.log('dsh web: http://10.1.2.3:9999/?token=abc');
setInterval(() => {}, 1000);
`);
  const server = makeServer(fake);
  try {
    await assert.rejects(server.start(), /non-loopback/i);
  } finally {
    await server.stop();
    removeDirectory(fake.directory);
  }
});

test('server enforces the startup deadline and kills the process', async () => {
  const fake = writeFakeDsh(`setInterval(() => {}, 1000);`);
  const server = makeServer(fake, { startupTimeoutMs: 700 });
  try {
    await assert.rejects(server.start(), /did not become healthy/i);
    assert.equal(await server.checkHealth(), false);
  } finally {
    await server.stop();
    removeDirectory(fake.directory);
  }
});

