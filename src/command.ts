import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** Typed configuration/launch failure with a stable code shown in logs. */
export class DshError extends Error {
  constructor(
    message: string,
    readonly code = 'DSH_ERROR'
  ) {
    super(message);
    this.name = 'DshError';
  }
}

/** A resolved executable and how it must be launched. */
export interface ResolvedDsh {
  file: string;
  /**
   * Windows `.cmd`/`.bat` shims need `cmd.exe` plus verbatim argument handling.
   * Everything else can be spawned directly.
   */
  kind: 'direct' | 'cmd';
}

/**
 * Resolve the configured dsh command. A bare name is searched on PATH; a path is
 * used directly. On Windows the npm `dsh.cmd` shim is selected before the
 * extensionless POSIX shim that npm also creates.
 */
export function resolveDshCommand(spec: string): ResolvedDsh {
  let configured = (spec || '').trim();
  if (!configured) {
    throw new DshError(
      'The dsh executable is not configured. Set "dsh.path" to the dsh command or full path.',
      'DSH_NOT_CONFIGURED'
    );
  }
  if (
    (configured.startsWith('"') && configured.endsWith('"')) ||
    (configured.startsWith("'") && configured.endsWith("'"))
  ) {
    configured = configured.slice(1, -1).trim();
  }
  if (configured === '~' || configured.startsWith('~/') || configured.startsWith('~\\')) {
    configured = path.join(os.homedir(), configured.slice(1));
  }

  const looksLikePath = path.isAbsolute(configured) || /[\\/]/.test(configured) || configured.startsWith('.');
  let file: string | undefined;

  if (looksLikePath) {
    file = path.resolve(configured);
    if (process.platform === 'win32' && !path.extname(file)) {
      // `...\dsh` is the extensionless POSIX shim npm writes next to dsh.cmd.
      // Prefer a runnable Windows sibling when one exists.
      for (const ext of ['.cmd', '.exe', '.bat']) {
        if (isFile(file + ext)) {
          file += ext;
          break;
        }
      }
    }
    if (!isFile(file)) {
      throw new DshError(`dsh was not found at: ${configured}`, 'DSH_NOT_FOUND');
    }
  } else {
    file = findOnPath(configured);
    if (!file) {
      throw new DshError(
        `dsh was not found on PATH (looked for "${configured}"). ` +
          'Install @deepseek-ai/dsh globally or set "dsh.path" to the dsh command.',
        'DSH_NOT_FOUND'
      );
    }
  }

  if (process.platform === 'win32' && !path.extname(file)) {
    for (const ext of ['.cmd', '.exe', '.bat']) {
      if (isFile(file + ext)) {
        file += ext;
        break;
      }
    }
    if (!path.extname(file) && isPosixShim(file)) {
      throw new DshError(
        `"${file}" is npm's extensionless POSIX shim and cannot run on Windows. ` +
          'Use the matching dsh.cmd instead (for example, set "dsh.path" to dsh.cmd).',
        'DSH_UNSUPPORTED_SHIM'
      );
    }
  }

  const ext = path.extname(file).toLowerCase();
  if (process.platform === 'win32' && ext === '.ps1') {
    throw new DshError(
      `PowerShell shims are not supported directly: ${file}. Use dsh.cmd instead.`,
      'DSH_UNSUPPORTED_SHIM'
    );
  }
  if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
    return { file, kind: 'cmd' };
  }
  return { file, kind: 'direct' };
}

/**
 * Build the launcher arguments for `dsh web`.
 *
 * The extension always starts the web profile itself and always suppresses the
 * default-browser handoff, because the UI is embedded in VS Code. Anything that
 * would move the listener away from a plain loopback HTTP origin is rejected:
 * the embedding proxy depends on that origin.
 *
 * @param baseArgs user-configured launcher arguments (default `["web","--no-open"]`).
 * @param port listener port; `0` asks the operating system for a free port.
 */
export function buildWebArgs(baseArgs: string[], port: number): string[] {
  validateArgs(baseArgs);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new DshError(`Invalid dsh web port: ${String(port)}`, 'DSH_BAD_ARGS');
  }

  const args = [...baseArgs];
  for (const forbidden of [
    '--help',
    '-h',
    '--version',
    '-V',
    '--public-url',
    '--trusted-host',
    '--tls-cert',
    '--tls-key',
    '--host',
    '--patch',
    '--dump-config',
    '--dump-default-config',
    '--dump-config-schema',
    '--from-default-profile'
  ]) {
    if (args.some((arg) => arg === forbidden || arg.startsWith(`${forbidden}=`))) {
      throw new DshError(
        `"dsh.args" must not contain ${forbidden}: the extension owns the loopback listener.`,
        'DSH_BAD_ARGS'
      );
    }
  }
  if (args.some((arg) => arg === 'plugin')) {
    throw new DshError('"dsh.args" must launch the web profile, not the plugin command.', 'DSH_BAD_PROFILE');
  }

  // Determine which profile the user asked for. `dsh web` is shorthand for
  // `dsh --profile web`; support both spellings and reject other profiles.
  let profileIndex = -1;
  let profile: string | undefined;
  const profileFlag = args.findIndex((arg) => arg === '--profile');
  const profileEquals = args.findIndex((arg) => arg.startsWith('--profile='));
  if (profileFlag >= 0) {
    profileIndex = profileFlag;
    profile = args[profileFlag + 1];
  } else if (profileEquals >= 0) {
    profileIndex = profileEquals;
    profile = args[profileEquals].slice('--profile='.length);
  }

  if (profileIndex >= 0) {
    if (profile !== 'web') {
      throw new DshError(
        `This extension requires the "web" dsh profile, but "dsh.args" selects "${profile ?? ''}".`,
        'DSH_BAD_PROFILE'
      );
    }
    // Drop the launcher-level profile pair; the web subcommand below is the
    // same thing and keeps the argument order canonical.
    args.splice(profileIndex, profileFlag >= 0 ? 2 : 1);
  }

  const webIndex = args.indexOf('web');
  if (webIndex >= 0) {
    args.splice(webIndex, 1);
  } else if (args.length > 0 && !args[0].startsWith('-')) {
    throw new DshError(
      `"dsh.args" must launch the "web" profile, but it starts with "${args[0]}".`,
      'DSH_BAD_PROFILE'
    );
  }

  // The extension owns the port and the browser handoff.
  for (let index = args.length - 1; index >= 0; index -= 1) {
    const arg = args[index];
    if (arg === '--port') {
      args.splice(index, 2);
    } else if (arg.startsWith('--port=')) {
      args.splice(index, 1);
    } else if (arg === '--no-open') {
      // Re-added below in a canonical position.
      args.splice(index, 1);
    }
  }

  // The launcher's own `web` subcommand must come first: the dsh command line
  // parser hands everything after it to the booted profile's app.
  args.unshift('web');
  args.push('--no-open', '--port', String(port));
  return args;
}

/** True when a dsh command can be resolved without spawning it. */
export function isDshAvailable(spec: string): boolean {
  try {
    resolveDshCommand(spec);
    return true;
  } catch {
    return false;
  }
}

/** Quote one argument for `cmd.exe /s /c`, which strips the outer quotes. */
export function quoteCmdArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '""')}"`;
}

/** Build the single command line `cmd.exe /d /s /c` will execute. */
export function buildCmdLine(file: string, args: string[]): string {
  return `"${quoteCmdArg(file)} ${args.map(quoteCmdArg).join(' ')}"`;
}

function validateArgs(args: string[]): void {
  if (!Array.isArray(args)) {
    throw new DshError('"dsh.args" must be an array of strings.', 'DSH_BAD_ARGS');
  }
  for (const arg of args) {
    if (typeof arg !== 'string') {
      throw new DshError('"dsh.args" must contain only strings.', 'DSH_BAD_ARGS');
    }
    if (/[\0\r\n]/.test(arg) || (process.platform === 'win32' && arg.includes('"'))) {
      throw new DshError(
        process.platform === 'win32'
          ? '"dsh.args" cannot contain quotes or control characters on Windows.'
          : '"dsh.args" cannot contain control characters.',
        'DSH_BAD_ARGS'
      );
    }
  }
}

function findOnPath(name: string): string | undefined {
  const dirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => dir.replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
  const hasExtension = !!path.extname(name);
  const extensions =
    process.platform === 'win32'
      ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter((extension) => /^\.(exe|cmd|bat|com)$/i.test(extension))
      : [''];
  if (process.platform === 'win32' && extensions.length === 0) {
    extensions.push('.EXE', '.CMD', '.BAT', '.COM');
  }
  const candidates = hasExtension
    ? [name]
    : process.platform === 'win32'
      ? [...extensions.map((ext) => name + ext), name]
      : [name];

  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      if (isFile(full)) return full;
    }
  }
  return undefined;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function isPosixShim(file: string): boolean {
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(file, 'r');
    const header = Buffer.alloc(2);
    const read = fs.readSync(descriptor, header, 0, 2, 0);
    return read === 2 && header.toString('utf8') === '#!';
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch {
        /* ignore */
      }
    }
  }
}
