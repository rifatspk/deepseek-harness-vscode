import * as vscode from 'vscode';
import { Controller } from './controller';

let controller: Controller | undefined;

export function activate(context: vscode.ExtensionContext): void {
  const instance = new Controller(context);
  controller = instance;

  context.subscriptions.push(
    instance,
    vscode.window.registerWebviewViewProvider('dsh.chatView', instance.surface, {
      webviewOptions: { retainContextWhenHidden: true }
    }),
    vscode.commands.registerCommand('dsh.openChat', () => instance.openChat()),
    vscode.commands.registerCommand('dsh.newChat', () => instance.newChat()),
    vscode.commands.registerCommand('dsh.startServer', () => instance.start()),
    vscode.commands.registerCommand('dsh.stopServer', () => instance.stop()),
    vscode.commands.registerCommand('dsh.restartServer', () => instance.restart()),
    vscode.commands.registerCommand('dsh.showLogs', () => instance.showLogs()),
    vscode.commands.registerCommand('dsh.openInBrowser', () => instance.openInBrowser()),
    vscode.commands.registerCommand('dsh.openSettings', () => instance.openSettings()),
    vscode.commands.registerCommand('dsh.statusMenu', () => instance.showStatusMenu()),
    vscode.commands.registerCommand('dsh.getDiagnostics', () => instance.diagnostics())
  );

  instance.activate();
}

export function deactivate(): void {
  controller?.deactivateNow();
  controller = undefined;
}
