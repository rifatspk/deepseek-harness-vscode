# Changelog

## 0.3.0

### Changed

- **Published as DeepSeek Harness for VS Code** under the `rifatspk` publisher (`rifatspk.deepseek-harness-vscode`). The VSIX is distributed through GitHub Releases instead of being committed to the repository, and a tag-triggered workflow builds the release assets.
- **Rewritten around `dsh web`.** The extension no longer runs the headless profile per message. It starts `dsh web --no-open` as a hidden background process for the opened folder, embeds the real DSH web UI in a webview, and keeps every DSH feature (models, approvals, history, tool timeline, workspaces, jobs, plugins) available unchanged.
- **Auto-start on window open** (`onStartupFinished`). The server, folder, and chat selection happen without command-palette actions. A status-bar item reports starting/running/stopped/error.
- **Works on the opened folder.** `dsh web` runs with the first workspace folder as its working directory. Multi-root windows use the first root.
- **Folder-level chat continuity.** The newest non-blank chat whose recorded working directory matches the folder is resumed automatically. If the folder has no chat, a DSH Workspace is registered for it and a blank chat is created (an existing blank is reused, not recreated). A chat that is currently live in another DSH process is skipped because DSH allows one writer; a status-bar message explains the fresh chat.
- **Runs only inside VS Code.** The launch URL is never opened in a browser; `--no-open` is always passed. An explicit command can still open the local UI in a browser on request.
- **New UI surfaces:** the full UI in the activity-bar sidebar, plus an optional editor tab (`DeepSeek Harness: Open Chat`, `Ctrl+Alt+D`). The editor tab is more comfortable for the full DSH layout.
- **New server lifecycle:** health checks every 15 seconds, up to `dsh.maxRestarts` automatic restarts, clean process-tree shutdown on deactivate, and restart when the workspace folder or relevant settings change.
- Settings replaced: `dsh.path`, `dsh.args`, `dsh.port`, `dsh.autoStart`, `dsh.reuseSession`, `dsh.autoOpenChat`, `dsh.maxRestarts`. The old headless settings (`dsh.useSession`, `dsh.includeHistory`, `dsh.maxHistoryTurns`, `dsh.maxSelectionChars`, `dsh.showReasoning`) are gone.
- Commands replaced with `dsh.openChat`, `dsh.newChat`, `dsh.startServer`, `dsh.stopServer`, `dsh.restartServer`, `dsh.showLogs`, `dsh.openInBrowser`, `dsh.openSettings`, and `dsh.statusMenu`.

### Added

- **Token exchange and cookie isolation.** The extension reads the startup URL from stdout, exchanges the launch token for the signed session cookie without a browser, and never logs or exposes the token. The iframe sees only a loopback proxy.
- **Loopback reverse proxy** with a random 24-character path, signed-cookie attachment, Host/Origin/Fetch-Metadata request policy, absolute redirect rewriting, WebSocket tunnelling for `/api/remote.mux`, and injected session selection through `localStorage["dsh.sessions.current"]`.
- **Server API client** for `session/list`, `workspace/create`, and `session/create`, including pagination-free visible session rows, subagent exclusion, and canonical-path matching (symlinks and Windows short paths).
- **Boot bridge and `dsh.getDiagnostics`.** The embedded document reports its title back to the extension, and the upgrade-path VS Code integration test now waits for the real UI to boot, verifies the iframe loaded, and checks the selected/created session instead of only checking command registration.
- Node unit tests for command construction, server startup/token exchange/health/timeout/teardown, session selection and creation, proxy HTTP/WebSocket/seed/security behavior, and seed escaping.
- Repository metadata: author/attribution, project icon, issue and repository links, and the tag-triggered release workflow.

### Removed

- The Vue webview chat UI, its build pipeline (`webview-ui/`, `dist/`), the headless `dshRunner`, and the old session-log reader. Version 0.3.0 is a full rewrite around the DSH web UI.
- The `dsh.askAboutSelection` command, editor context menu, JS DOM webview tests, and Markdown renderer tests that only served the removed UI.
- Out-of-tree artifacts (old VSIX files, feature notes, archived source snapshots, and manual probe scripts) are no longer part of the repository.

### Known limitations

- Local desktop VS Code only. Remote-SSH/WSL/containers cannot reach the loopback server from the rendered webview and show a clear error instead.
- Native VS Code diff approval and selection-context actions are not part of this phase; the DSH UI's own approvals, diffs, and `@` references are used.
- Each window runs its own server; browsers' DSH UI and VS Code share history through `$DSH_HOME`, but a chat running in two places at once is still one DSH session with its normal writer lock.

## 0.2.1

### Fixed

- The session sidebar now reads every session under `$DSH_HOME/sessions`, labels each with its workspace, and lists current-workspace sessions first. Previously it filtered to the current workspace, so chats recorded under another workspace (including the dsh web UI) appeared to be missing. The empty state now prints the scanned `$DSH_HOME`.
- Added a sidebar refresh button and log line for session scans.
- Sessions from another workspace open read-only; the next send starts a fresh session in the current workspace with the transcript as context.
- Moved model, effort, access, token, cache, context, and access-policy controls into a dock **below** the composer. Only **Chat** and **Trajectory** remain above the conversation.

## 0.2.0

### Fixed

- Replaced the machine-specific default `dsh.path` with PATH resolution. A bare `dsh`, `dsh.cmd`, or an explicit path now works.
- Fixed Windows `.cmd`/`.bat` launching. The previous `cmd` + quoted executable fallback produced broken command lines; the shim is now run through `cmd.exe /d /s /c` with verbatim arguments.
- Sent prompts over stdin using the headless profile's `-` task marker. This removes command-line length limits and prompt quoting bugs, including the old temporary-file fallback.
- Added `--json` event handling: session ids, status, committed text, reasoning, tool calls, tool results, and errors. The UI no longer waits silently for the final answer.
- Added persisted session continuity via `--session-id`, with automatic detection of expired sessions and fallback history.
- Fixed stale-run updates after Stop/New Chat with per-run ids and generation checks.
- Fixed double-send and stalled busy state: the webview marks itself busy immediately, and every extension-side failure now posts a matching `done`.
- Fixed lost prefills when **Ask About Selection** focuses a not-yet-loaded webview by queueing messages until the webview sends `ready`.
- Fixed running the active file from a different multi-root folder (the workspace root is stable; outside paths are sent as absolute paths).
- Fixed reasoning/error text being appended to the assistant answer and saved as chat history.
- Fixed process cleanup on extension deactivation and Stop; Windows uses `taskkill /T /F`, other platforms kill the process group.
- Fixed the webview state write on every streamed chunk; saves are now throttled and capped.
- Fixed Enter submitting during CJK IME composition.
- Added a clipboard fallback when the async clipboard API is unavailable.
- Improved Markdown rendering: headings, ordered/unordered/task lists, blockquotes, tables, horizontal rules, links, emphasis, strikethrough, and unterminated code fences while streaming. All text remains escaped.
- Auto-scroll now stops when the user scrolls up and offers a “Latest” jump button.
- Added tool-activity rows with collapsible input/result details and thumb-friendly error actions.
- Added a strict Content-Security-Policy, a cryptographic nonce, and a clearer “webview not built” page.
- Fixed packaging: `.vscodeignore` now whitelists only runtime files, so `src`, `webview-ui/node_modules`, source maps, and temporary files are not shipped. Added `vscode:prepublish` so packaging always rebuilds.
- Raised `engines.vscode` and `@types/vscode` to 1.144.0.
- Added explicit activation events, trusted-workspace/virtual-workspace capabilities, and the missing `Show Logs`/`Open Settings` commands.
- Fixed `F5` extension development host crashes by isolating the debug host (`--disable-extensions`, `--disable-workspace-trust`, explicit folder, `--new-window`) and adding a no-debug launch configuration. Insiders logs showed the old dev host's extension host aborting with code 134 while loading unrelated installed extensions.
- Removed verbose `trace: true` from the debug launch so js-debug no longer prints “Verbose logs are written to…”. The remaining `DEP0169` warning is from VS Code Insiders' own `@vscode/proxy-agent`/built-in TypeScript chat extension, not this extension.

### Added

- Rebuilt the panel around a web-style shell: toggleable session/workspace sidebar, chat and trajectory tabs, model/effort/access selectors, and a token/cache/context/access stats bar. Removed the welcome suggestion cards.
- The session sidebar now scans every workspace under `$DSH_HOME/sessions`, labels each session with its workspace, lists the current workspace first, and shows the scanned `$DSH_HOME` when empty. Sessions from another workspace open read-only and start a fresh current-workspace session with transcript context on the next send.
- Moved model, effort, access, token, cache, context, and access-policy controls into a dock below the composer. Only **Chat** and **Trajectory** remain above the conversation.
- A **Sessions** picker in the chat header, view title, and command palette. It reads persisted `dsh` session logs from `$DSH_HOME/sessions`, filters them to the current workspace, restores the selected user/assistant transcript, and continues that session.
- Per-workspace model/effort overrides applied through a generated dsh `--patch`, and access selection through `DSH_PERMISSION_MODE`.
- Session metadata parsing for model, provider, reasoning effort, token usage, cache reads/writes, context window, approval policy, sandbox mode, and agent preset.
- Restored tool trajectories from session logs plus a live trajectory tab.
- Automatic session titles in the header after a run completes, persisted in workspace state.
- `dsh.useSession`, `dsh.maxSelectionChars`, and `dsh.showReasoning` settings.
- Output channel with command, stderr, and exit diagnostics.
- README, LICENSE, and CHANGELOG.
- `node:test` coverage for argument construction, executable resolution, JSON streaming, stdin delivery, session ids, failure exits, provider session handling, Markdown rendering, and a jsdom webview mount/stream test.
- A VS Code integration test that launches the editor, activates the extension, and exercises its commands.
- Vue typechecking with `vue-tsc` as part of the webview build.

## 0.1.0

- Initial sidebar chat proof of concept.
