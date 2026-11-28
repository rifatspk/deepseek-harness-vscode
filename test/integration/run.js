'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runTests } = require('@vscode/test-electron');

function findLocalVscode() {
  const candidates = [
    process.env.VSCODE_EXECUTABLE,
    process.env.LOCALAPPDATA &&
      path.join(process.env.LOCALAPPDATA, 'Programs', 'Microsoft VS Code', 'Code.exe'),
    '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
    '/usr/share/code/code',
    '/usr/bin/code'
  ].filter(Boolean);
  return candidates.find((candidate) => {
    try {
      return fs.statSync(candidate).isFile();
    } catch {
      return false;
    }
  });
}

async function main() {
  const vscodeExecutablePath = findLocalVscode();
  if (!vscodeExecutablePath) {
    console.log(
      'Skipping integration test: no local VS Code executable found. ' +
        'Set VSCODE_EXECUTABLE to run it.'
    );
    return;
  }

  const dsh = spawnSync('dsh', ['--version'], { shell: true, encoding: 'utf8' });
  if (dsh.status !== 0) {
    console.log('Skipping integration test: `dsh --version` failed, so no web server can start.');
    return;
  }

  const extensionDevelopmentPath = path.resolve(__dirname, '..', '..');
  const extensionTestsPath = path.resolve(__dirname, 'suite.js');
  // A stable workspace keeps the generated DSH Workspace and blank Session
  // reusable across runs instead of adding a fresh project every time.
  const workspace = path.join(os.tmpdir(), 'dsh-vscode-it-workspace');
  fs.rmSync(workspace, { recursive: true, force: true });
  fs.mkdirSync(path.join(workspace, '.vscode'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'sample.txt'), 'integration test workspace\n', 'utf8');
  fs.writeFileSync(
    path.join(workspace, '.vscode', 'settings.json'),
    JSON.stringify({ 'dsh.autoStart': true, 'dsh.autoOpenChat': true }, null, 2),
    'utf8'
  );

  try {
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', '--new-window']
    });
  } finally {
    fs.rmSync(path.join(extensionDevelopmentPath, '.vscode-test'), {
      recursive: true,
      force: true
    });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
