<div align="center">

<img src="media/icon.png" width="112" alt="DeepSeek Harness for VS Code" />

<h1>DeepSeek Harness for VS Code</h1>

<p><strong>The DeepSeek Harness coding agent, living inside VS Code.</strong></p>

<p>
  Open a folder, and this extension starts <code>dsh web</code> in the background, embeds the real
  <a href="https://github.com/deepseek-ai/deepseek-harness">DeepSeek Harness</a> interface, and
  resumes that folder's chat — no browser tab, no terminal juggling, no copy-pasted context.
</p>

<p>
  <img alt="Version 0.3.0" src="https://img.shields.io/badge/version-0.3.0-2ea44f?style=flat-square">
  <img alt="VS Code 1.144+" src="https://img.shields.io/badge/VS%20Code-1.144%2B-007ACC?style=flat-square&logo=visualstudiocode&logoColor=white">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
  <img alt="Windows, macOS, Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey?style=flat-square">
</p>

<p>
  <a href="https://github.com/rifatspk/deepseek-harness-vscode/releases/latest">
    <img alt="Download the latest VSIX" src="https://img.shields.io/badge/Download%20VSIX-latest-2ea44f?style=for-the-badge&logo=visualstudiocode&logoColor=white">
  </a>
  <a href="https://github.com/rifatspk/deepseek-harness-vscode/releases/latest/download/deepseek-harness-vscode.vsix">
    <img alt="Direct VSIX download" src="https://img.shields.io/badge/Direct%20download-.vsix-0e639c?style=for-the-badge&logo=github&logoColor=white">
  </a>
</p>

<p><sub>VSIX builds live in <a href="https://github.com/rifatspk/deepseek-harness-vscode/releases">GitHub Releases</a>, not in the source tree.</sub></p>

</div>

---

<details>
<summary><strong>Contents</strong></summary>

- [Why this exists](#why-this-exists)
- [Highlights](#highlights)
- [Requirements](#requirements)
- [Download and install](#download-and-install)
- [Quick start](#quick-start)
- [Sessions and folders](#sessions-and-folders)
- [Settings](#settings)
- [Commands](#commands)
- [How it works](#how-it-works)
- [Security and privacy](#security-and-privacy)
- [Troubleshooting](#troubleshooting)
- [Development](#development)
- [Roadmap](#roadmap)
- [Contributing](#contributing)
- [License](#license)
- [Author](#author)

</details>

## Why this exists

VS Code is where the code is. DeepSeek Harness is where the agent is. Switching between the two all
day is friction: another window, another session, and a lot of “let me paste that file for you”.

This extension removes that gap. It is deliberately **not** a second chat UI. It runs the real
`dsh web` application for the folder you opened and embeds that application — with its models,
approvals, tool timeline, workspace files, jobs, schedules, plugins, and session history — directly
inside VS Code.

## Highlights

- **Zero-setup startup.** When VS Code opens a folder, `dsh web --no-open` starts in the background
  for that folder. No terminal is shown and no browser window opens.
- **The real DSH UI.** Model selection, permission modes, diffs, the tool-call timeline, workspace
  files, jobs, schedules, and plugins all work exactly as they do in the browser.
- **Folder-native sessions.** The newest chat recorded for the opened folder is resumed
  automatically. If the folder has no chat, a workspace and a blank chat are created for it.
- **Two comfortable surfaces.** Use the compact Activity Bar view, or open the same UI in an editor
  tab with `Ctrl+Alt+D` when you want the full canvas.
- **Built to stay alive.** Health checks, automatic restarts after a crash, clean process-tree
  shutdown, and a status bar that tells you what is happening.
- **Local by design.** The server binds to `127.0.0.1`. The launch token never reaches the webview,
  and the extension itself collects no telemetry.

## Requirements

| Requirement | Details |
| --- | --- |
| **VS Code** | 1.144.0 or newer, local desktop window |
| **DeepSeek Harness** | `dsh` CLI installed; run `dsh --version` in a terminal |
| **Model access** | A DSH profile with a working model (API key or account login) — the same setup the DSH web UI uses |
| **Workspace** | A trusted local folder (the extension is disabled in untrusted and virtual workspaces) |

Install or update the CLI:

```sh
npm install -g @deepseek-ai/dsh
dsh --version
```

> **Remote windows are not supported yet.** In Remote-SSH, WSL, containers, or Codespaces the server
> runs on the remote host while the webview is rendered on the client, so the loopback iframe cannot
> reach it. Open the folder in a local desktop window instead.

## Download and install

The VSIX is **not committed to this repository**. Every tagged release builds it and attaches it to
**GitHub Releases**, which keeps the source tree clean and gives you a stable download URL.

| Resource | Link |
| --- | --- |
| **Latest release** | [github.com/rifatspk/deepseek-harness-vscode/releases/latest](https://github.com/rifatspk/deepseek-harness-vscode/releases/latest) |
| **Stable VSIX** | [deepseek-harness-vscode.vsix](https://github.com/rifatspk/deepseek-harness-vscode/releases/latest/download/deepseek-harness-vscode.vsix) |
| **Versioned VSIX** | attached to the same release as `deepseek-harness-vscode-<version>.vsix` |

### Install from the command line

```sh
code --install-extension deepseek-harness-vscode.vsix
```

On Windows, use `code.cmd` if `code` is not on your `PATH`.

### Install from VS Code

1. Download the VSIX from the latest release.
2. Open **Extensions** (`Ctrl+Shift+X`) → `...` → **Install from VSIX…**
3. Select the file and reload the window.

## Quick start

1. **Install the dsh CLI** and make sure `dsh --version` works.
2. **Install this extension** from the VSIX above and reload VS Code.
3. **Open a folder** — this is the folder the agent will work in.
4. Click the **🐋 DeepSeek Harness** icon in the Activity Bar, or press `Ctrl+Alt+D` to open the
   editor-tab view.
5. If this is your first DSH session, configure your model in the embedded UI's Settings page.

That's it. The status bar shows `DSH` while the server is starting, running, stopped, or failed.
Click it for a menu with **Open Chat**, **New Chat**, **Start/Stop/Restart Server**, **Show Logs**,
**Open UI in Browser**, and **Settings**.

## Sessions and folders

- **One folder, one workspace.** Each VS Code window works on its **first workspace folder**. In a
  multi-root window the first root is used; open the folder you want in its own window for a separate
  chat history.
- **Resume by working directory.** On startup the extension picks the most recently updated,
  non-blank chat whose recorded working directory matches the folder. Subagent sessions and chats
  from other folders are ignored.
- **No chat yet? A new one is created.** A DSH Workspace is registered for the folder and a blank
  chat is created there. A previous blank chat is reused so window reloads do not pile up empty
  sessions.
- **One writer at a time.** DSH allows a single writer per chat. If the folder's newest chat is live
  in another DSH process (for example the browser UI), it is skipped and a new chat is started here;
  the status bar explains why. This keeps the VS Code chat writable instead of attaching read-only.
- **New Chat** always creates a fresh blank chat in the current folder and reloads the embedded UI.
- **Shared history.** The embedded UI and the browser DSH UI read the same `$DSH_HOME/sessions`
  store, so your chats follow you between surfaces.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `dsh.path` | `dsh` | dsh command or full path. Bare names are resolved from `PATH`; on Windows `dsh.cmd` is preferred. |
| `dsh.args` | `["web", "--no-open"]` | Launcher arguments. The extension always starts the `web` profile, adds `--no-open`, and owns `--port`. Flags that move the listener off plain loopback HTTP (`--host`, `--tls-*`, `--public-url`, `--trusted-host`, `--patch`) are rejected. |
| `dsh.port` | `0` | Internal `dsh web` port. `0` asks the OS for a free port, recommended when several VS Code windows use DSH. |
| `dsh.autoStart` | `true` | Start the server when VS Code opens a folder. |
| `dsh.reuseSession` | `true` | Resume the folder's newest chat. When off, every window starts a new chat. |
| `dsh.autoOpenChat` | `false` | Open the editor-tab chat automatically when the extension activates. |
| `dsh.maxRestarts` | `3` | Automatic restarts after `dsh web` crashes before showing an error. |

Open the settings with **DeepSeek Harness: Open Settings** (`Ctrl+,` then search `dsh`).

## Commands

| Command | What it does |
| --- | --- |
| **Open Chat** (`Ctrl+Alt+D`) | Open the embedded UI in an editor tab. |
| **New Chat** | Create a blank chat in the current folder and switch to it. |
| **Start Server** | Start `dsh web` if it is stopped. |
| **Stop Server** | Stop the server and the embedded UI. |
| **Restart Server** | Replace the server and reopen the UI. |
| **Show Server Logs** | Open the **DeepSeek Harness** output channel. |
| **Open UI in Browser** | Open the local proxy URL in your default browser (never automatic). |
| **Open Settings** | Open the `dsh.*` settings. |
| **Server Menu** | The status-bar menu; intentionally hidden from the Command Palette. |

## How it works

```mermaid
flowchart LR
    WV["VS Code webview<br/>(sidebar or editor tab)"] --> PX["Loopback proxy<br/>127.0.0.1:port/secret"]
    EX["Extension host"] -- spawn --> SRV["dsh web --no-open"]
    EX -- "token → cookie" --> SRV
    EX --- PX
    PX -- "HTTP + WebSocket" --> SRV
    SRV --> HOME[("$DSH_HOME<br/>sessions · workspaces · profile")]
```

1. **Spawn.** The extension starts `dsh web --no-open --port <free>` with the opened folder as its
   working directory, hidden from view.
2. **Authenticate.** `dsh web` prints a one-time launch URL on stdout. The extension reads it,
   exchanges the token for the signed session cookie, and keeps that cookie in the extension host.
3. **Choose the chat.** Through the DSH HTTP API it finds the folder's newest usable chat, or creates
   a workspace plus a blank chat when none exists.
4. **Bridge.** A loopback reverse proxy attaches the cookie, forwards the UI's HTTP and WebSocket
   traffic, and injects the chosen session into the app's persisted selection before it boots.
5. **Embed.** The webview loads the proxy URL in an iframe. The app sees one same-origin interface;
   the webview never sees the dsh server origin or the cookie.

The proxy exists because the dsh web server protects its UI with a `SameSite=Strict` cookie and a
Host/Origin fence. A VS Code webview iframe is a third-party context, so that cookie would never be
sent and every API call would be rejected. The extension performs the token exchange itself and the
proxy speaks to dsh with the cookie already attached.

## Security and privacy

- The server listens on **loopback only**; the port is OS-assigned unless you pin `dsh.port`.
- The launch token is exchanged immediately and **never written to logs or the webview**.
- The webview loads only the local proxy URL, under a random 24-character path, and the proxy
  rejects cross-site browser requests and non-loopback `Host` headers.
- The proxy is still a local capability: any process running as your user that learns its URL could
  use it. Treat it like any other local developer tool.
- The extension requires a trusted workspace because dsh can read and modify files and run commands.
- The extension itself sends nothing anywhere. Your configured model provider receives the prompts
  and tool context according to your DSH profile.
- This is a community project, not an official DeepSeek product.

## Troubleshooting

### `dsh was not found`

Check `dsh --version` in a terminal. If it works elsewhere, set `dsh.path` to the full command path.
On Windows point it at `dsh.cmd`, not `dsh.ps1`.

### “This extension requires the web profile”

The old 0.2.x extension used the `headless` profile. If you customized `dsh.args`, reset it:

```json
"dsh.args": ["web", "--no-open"]
```

### “DeepSeek Harness could not start”

Open **DeepSeek Harness: Show Server Logs**. The output channel contains the exact command, working
directory, stdout/stderr, and the failure. The most common causes are a broken dsh profile/plugin or
a stale `dsh.args` value. Confirm in a terminal:

```powershell
dsh web --no-open --port 3080
```

### The UI is blank or says “authentication required”

Restart the server. The cookie expires after 30 days, and the proxy rebinds to a fresh server after
every restart. Logs show the token exchange and any 401/403.

### An old chat did not resume

Resuming matches the chat's recorded working directory against the VS Code folder. A chat created in
another folder, or a folder that was moved or renamed, will not match. Open it manually in the DSH
sidebar or use **New Chat**.

### The newest chat is running in another process

DSH allows one writer per chat. Stop the browser DSH instance that owns it (or use a folder whose
chat is not live), then restart the VS Code server; the chat will be resumed.

### Several windows or a busy port

Leave `dsh.port` at `0`. Every window starts its own server and picks a free port automatically.

### The sidebar feels cramped

The full DSH UI needs width. Use **Open Chat** to move it to an editor tab, or drag the sidebar
wider.

### Remote-SSH, WSL, containers

Not supported in this version. The embedded iframe must reach the server on the same machine as the
VS Code window.

### Where are my sessions?

`$DSH_HOME/sessions` — normally `~/.dsh/sessions`. Both the embedded UI and the browser DSH UI see
the same data.

## Development

```sh
git clone https://github.com/rifatspk/deepseek-harness-vscode.git
cd deepseek-harness-vscode
npm install
npm run build      # compile TypeScript -> out/
npm test           # build + Node unit tests
npm run package    # produce the VSIX (gitignored)
```

Press <kbd>F5</kbd> to launch an Extension Development Host using `.vscode/launch.json`.

### Project structure

| Path | Responsibility |
| --- | --- |
| `src/command.ts` | dsh executable resolution and web launcher arguments |
| `src/server.ts` | Spawn `dsh web`, parse the launch URL, exchange token → cookie, health, teardown |
| `src/api.ts` | Authenticated client for `session/list`, `workspace/create`, `session/create` |
| `src/session.ts` | Folder path canonicalization and the resume/create chat decision |
| `src/proxy.ts` | Loopback HTTP/WebSocket proxy, session-seed injection, request policy |
| `src/controller.ts` | Lifecycle, restart policy, status bar, commands, diagnostics |
| `src/view.ts` | Webview HTML for the sidebar and editor tab |
| `src/processes.ts` | Process-tree kill, port helpers |
| `test/` | Node unit tests and the VS Code integration test |

### Tests

- `npm test` runs the unit suite (command construction, server lifecycle, session selection, proxy
  HTTP/WebSocket/seed/security). It uses fake dsh processes and needs no network or model access. The
  suite runs on Windows locally and on Ubuntu in the release workflow.
- `npm run test:integration` launches a real local VS Code with a real `dsh web`, waits for the
  embedded UI to boot, verifies the iframe and the selected session, then stops the server. It needs
  `dsh` on `PATH` and is skipped when VS Code or dsh is unavailable.

### Releasing

Releases are automated. Bump the version in `package.json`, commit, then push a matching tag:

```sh
git tag v0.3.0
git push origin main --tags
```

The [release workflow](.github/workflows/release.yml) runs the tests, packages the extension, and
attaches both `deepseek-harness-vscode-<version>.vsix` and the stable-named
`deepseek-harness-vscode.vsix` to the GitHub Release. The README's direct download link always points
at the stable asset of the latest release.

## Roadmap

- Native VS Code diff review and approval cards.
- Editor selection, Problems panel, terminal, and Source Control context actions.
- A multi-root folder picker.
- Remote-SSH, WSL, and container support.
- Update checks and Marketplace publishing.
- A plugin manager and session search inside VS Code.

## Contributing

Issues and pull requests are welcome at
[github.com/rifatspk/deepseek-harness-vscode](https://github.com/rifatspk/deepseek-harness-vscode).

- Keep changes focused and explain the user-visible behavior.
- Run `npm test` before opening a PR; run `npm run test:integration` when touching the server, proxy,
  webview, or session flow.
- Do not commit a VSIX. Releases are built by the tag workflow.

## License

MIT © 2026 [Mohammad Rifat Khan](https://github.com/rifatspk). See [LICENSE](LICENSE).

## Author

<div align="center">

**Mohammad Rifat Khan**

[GitHub](https://github.com/rifatspk) · [Repository](https://github.com/rifatspk/deepseek-harness-vscode)

Built with ❤️ for the DeepSeek Harness community.

</div>

---

<div align="center">
<sub>DeepSeek Harness for VS Code is an independent community project. It is not affiliated with,
endorsed by, or sponsored by DeepSeek. DeepSeek Harness and dsh are projects of their respective
authors.</sub>
</div>
