'use strict';

const assert = require('node:assert/strict');
const vscode = require('vscode');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Runs inside the VS Code extension host with a real local dsh installation.
// The workspace settings enable autoStart and autoOpenChat, so this exercises
// the whole path: spawn `dsh web`, exchange its token, choose/create a chat,
// start the loopback proxy, and boot the embedded UI inside a webview.
async function run() {
  const extension = vscode.extensions.getExtension('rifatspk.deepseek-harness-vscode');
  assert.ok(extension, 'DeepSeek Harness extension was not discovered');
  await extension.activate();
  assert.equal(extension.isActive, true, 'extension did not activate');

  const commands = await vscode.commands.getCommands(true);
  for (const command of [
    'dsh.openChat',
    'dsh.newChat',
    'dsh.startServer',
    'dsh.stopServer',
    'dsh.restartServer',
    'dsh.showLogs',
    'dsh.openInBrowser',
    'dsh.openSettings',
    'dsh.statusMenu',
    'dsh.getDiagnostics'
  ]) {
    assert.ok(commands.includes(command), `missing command ${command}`);
  }

  let diagnostic;
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    diagnostic = await vscode.commands.executeCommand('dsh.getDiagnostics');
    if (diagnostic.phase === 'error') {
      throw new Error(`DeepSeek Harness failed to start: ${JSON.stringify(diagnostic, null, 2)}`);
    }
    if (
      diagnostic.phase === 'ready' &&
      diagnostic.iframeLoaded === true &&
      /DeepSeek Harness/i.test(String(diagnostic.appTitle || ''))
    ) {
      break;
    }
    await sleep(750);
  }

  assert.equal(diagnostic.phase, 'ready', `server did not become ready: ${JSON.stringify(diagnostic)}`);
  assert.equal(diagnostic.iframeLoaded, true, 'the embedded UI iframe never loaded');
  assert.match(String(diagnostic.appTitle), /DeepSeek Harness/i, 'the embedded UI did not boot');
  assert.ok(diagnostic.sessionId, 'no chat was selected or created for the folder');
  assert.ok(diagnostic.serverPort > 0, 'no dsh web port was reported');
  assert.ok(diagnostic.uiPort > 0, 'no proxy port was reported');

  await vscode.commands.executeCommand('dsh.stopServer');
  await sleep(500);
}

module.exports = { run };
