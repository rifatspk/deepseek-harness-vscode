'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { buildWebArgs, DshError, resolveDshCommand } = require('../out/command');

function assertDshError(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof DshError, `expected DshError, got ${error && error.constructor.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('buildWebArgs canonicalises the default launcher arguments', () => {
  assert.deepEqual(buildWebArgs(['web', '--no-open'], 0), ['web', '--no-open', '--port', '0']);
  assert.deepEqual(buildWebArgs(['--profile', 'web', '--no-open'], 3080), [
    'web',
    '--no-open',
    '--port',
    '3080'
  ]);
  assert.deepEqual(buildWebArgs(['--profile=web'], 0), ['web', '--no-open', '--port', '0']);
  assert.deepEqual(buildWebArgs(['web', '--verbose', '--no-open'], 0), [
    'web',
    '--verbose',
    '--no-open',
    '--port',
    '0'
  ]);
});

test('buildWebArgs owns the port even when the user configured one', () => {
  assert.deepEqual(buildWebArgs(['web', '--port', '4000', '--no-open'], 0), [
    'web',
    '--no-open',
    '--port',
    '0'
  ]);
  assert.deepEqual(buildWebArgs(['web', '--port=4000'], 1234), [
    'web',
    '--no-open',
    '--port',
    '1234'
  ]);
});

test('buildWebArgs rejects other profiles and unsafe flags', () => {
  assertDshError(() => buildWebArgs(['headless'], 0), 'DSH_BAD_PROFILE');
  assertDshError(() => buildWebArgs(['--profile', 'tui'], 0), 'DSH_BAD_PROFILE');
  assertDshError(() => buildWebArgs(['plugin', '--profile', 'web', 'add', 'x'], 0), 'DSH_BAD_PROFILE');
  assertDshError(() => buildWebArgs(['web', '--help'], 0), 'DSH_BAD_ARGS');
  assertDshError(() => buildWebArgs(['web', '--host', '0.0.0.0'], 0), 'DSH_BAD_ARGS');
  assertDshError(() => buildWebArgs(['web', '--public-url', 'https://example.test'], 0), 'DSH_BAD_ARGS');
  assertDshError(() => buildWebArgs(['web', '--patch', 'p.yml'], 0), 'DSH_BAD_ARGS');
  assertDshError(() => buildWebArgs(['web', '--no-open'], -1), 'DSH_BAD_ARGS');
  assertDshError(() => buildWebArgs(['web', '--no-open'], 70000), 'DSH_BAD_ARGS');
  assertDshError(() => buildWebArgs('web', 0), 'DSH_BAD_ARGS');
});

test('resolveDshCommand finds an explicit .cmd shim on Windows and rejects it as a POSIX shim otherwise', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-command-'));
  try {
    if (process.platform === 'win32') {
      const shim = path.join(directory, 'fake-dsh.cmd');
      fs.writeFileSync(shim, '@echo off\r\necho fake\r\n', 'utf8');
      const resolved = resolveDshCommand(path.join(directory, 'fake-dsh'));
      assert.equal(resolved.file.toLowerCase(), shim.toLowerCase());
      assert.equal(resolved.kind, 'cmd');

      const posix = path.join(directory, 'posix-shim');
      fs.writeFileSync(posix, '#!/usr/bin/env node\n', 'utf8');
      assertDshError(() => resolveDshCommand(posix), 'DSH_UNSUPPORTED_SHIM');
    } else {
      const executable = path.join(directory, 'fake-dsh');
      fs.writeFileSync(executable, '#!/usr/bin/env node\n', 'utf8');
      fs.chmodSync(executable, 0o755);
      const resolved = resolveDshCommand(executable);
      assert.equal(resolved.file, executable);
      assert.equal(resolved.kind, 'direct');
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('resolveDshCommand searches PATH for a bare name and handles quotes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh command-'));
  const originalPath = process.env.PATH;
  try {
    const fileName = process.platform === 'win32' ? 'path-dsh.cmd' : 'path-dsh';
    const shim = path.join(directory, fileName);
    fs.writeFileSync(shim, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', {
      encoding: 'utf8'
    });
    if (process.platform !== 'win32') fs.chmodSync(shim, 0o755);
    process.env.PATH = `${directory}${path.delimiter}${originalPath ?? ''}`;

    const resolved = resolveDshCommand('path-dsh');
    assert.equal(path.basename(resolved.file).toLowerCase(), fileName.toLowerCase());
    assert.equal(resolved.kind, process.platform === 'win32' ? 'cmd' : 'direct');

    const quoted = resolveDshCommand(`"${shim}"`);
    assert.equal(quoted.file.toLowerCase(), shim.toLowerCase());
  } finally {
    process.env.PATH = originalPath;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('resolveDshCommand reports a missing executable and an empty setting', () => {
  assertDshError(() => resolveDshCommand(''), 'DSH_NOT_CONFIGURED');
  assertDshError(() => resolveDshCommand('definitely-not-installed-dsh'), 'DSH_NOT_FOUND');
  const missing = path.join(os.tmpdir(), 'dsh-does-not-exist', 'dsh.cmd');
  assertDshError(() => resolveDshCommand(missing), 'DSH_NOT_FOUND');
});
