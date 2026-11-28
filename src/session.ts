import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SessionRow } from './api';

export type SessionMode = 'resume' | 'new';

export interface SessionChoice {
  sessionId: string;
  mode: SessionMode;
  title?: string;
  workspaceId?: string;
  updatedAt?: number;
  /** The folder's newest chat was live in another DSH process and was skipped. */
  skippedLive?: boolean;
}

/** The subset of {@link DshApi} the resolver needs; injectable for tests. */
export interface SessionResolverApi {
  listSessions(): Promise<SessionRow[]>;
  createWorkspace(directory: string): Promise<{ workspaceId: string; sessionIds?: string[] }>;
  createSession(request: {
    workspaceId?: string;
    cwd?: string;
    sessionId?: string;
    agentPreset?: string;
  }): Promise<{ sessionId: string; agentPreset?: string }>;
}

export interface ResolveSessionOptions {
  /** Resume the newest usable chat in the folder. False forces a new chat. */
  reuse: boolean;
  /** Force a fresh blank session even when reuse is on (the New Chat command). */
  forceNew?: boolean;
  log?: (line: string) => void;
}

/**
 * Choose the chat a VS Code folder should open.
 *
 * 1. Resume the most recently updated non-blank chat whose recorded working
 *    directory is the folder (subagent sessions are ignored).
 * 2. Otherwise ensure the folder has a Workspace record and a blank Session,
 *    and return that blank so the UI opens an empty conversation in the folder.
 *
 * A blank Session is reused instead of creating a new one on every window open.
 */
export async function resolveSessionForFolder(
  api: SessionResolverApi,
  folder: string,
  options: ResolveSessionOptions
): Promise<SessionChoice | undefined> {
  const log = options.log ?? (() => {});
  const canonical = canonicalPath(folder);
  const wantResume = options.reuse && options.forceNew !== true;
  let skippedLive = false;

  if (wantResume) {
    let rows: SessionRow[];
    try {
      rows = await api.listSessions();
    } catch (error) {
      log(`could not list dsh sessions: ${error instanceof Error ? error.message : String(error)}`);
      rows = [];
    }
    const candidate = pickResumeCandidate(rows, canonical);
    if (candidate) {
      log(
        `resuming ${candidate.sessionId}` +
          `${candidate.projections?.values?.title ? ` (${candidate.projections.values.title})` : ''}`
      );
      return {
        sessionId: candidate.sessionId,
        mode: 'resume',
        title: candidate.projections?.values?.title ?? undefined,
        updatedAt: candidate.updatedAt
      };
    }
    const live = pickLiveCandidate(rows, canonical);
    if (live) {
      skippedLive = true;
      log(
        `skipping ${live.sessionId}: it is live in another DSH process, which holds the write lock`
      );
    }
    log('no usable existing chat found for this folder; preparing a new one');
  }

  const workspace = await api.createWorkspace(canonical);
  log(`workspace ${workspace.workspaceId} for ${canonical}`);

  let blank: SessionRow | undefined;
  if (wantResume) {
    try {
      const rows = await api.listSessions();
      blank = pickBlankCandidate(rows, canonical, workspace.sessionIds);
    } catch {
      blank = undefined;
    }
  }

  const requestedId = blank?.sessionId ?? `session-${randomUUID()}`;
  const created = await api.createSession({ workspaceId: workspace.workspaceId, sessionId: requestedId });
  log(`new chat ${created.sessionId}${blank ? ' (reused blank)' : ''}`);
  return {
    sessionId: created.sessionId,
    mode: 'new',
    workspaceId: workspace.workspaceId,
    skippedLive: skippedLive || undefined
  };
}

/**
 * Newest non-blank ordinary Session whose recorded cwd is the folder and whose
 * Agent is not live in another process. DSH allows one writer per Session, so a
 * live chat cannot be resumed from this second server.
 */
export function pickResumeCandidate(rows: SessionRow[], folder: string): SessionRow | undefined {
  const wanted = normalizeForCompare(folder);
  const candidates = rows
    .filter((row) => {
      if (!row || typeof row.sessionId !== 'string' || !row.sessionId) return false;
      if (row.blank === true) return false;
      if (row.origin === 'subagent') return false;
      if (row.agentAvailable === true) return false;
      if (!row.cwd || !samePath(row.cwd, wanted)) return false;
      return true;
    })
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
  return candidates[0];
}

/** Newest live chat in the folder, used only to explain why one was skipped. */
export function pickLiveCandidate(rows: SessionRow[], folder: string): SessionRow | undefined {
  const wanted = normalizeForCompare(folder);
  return rows
    .filter(
      (row) =>
        row &&
        row.blank !== true &&
        row.origin !== 'subagent' &&
        row.agentAvailable === true &&
        typeof row.sessionId === 'string' &&
        row.cwd !== undefined &&
        samePath(row.cwd, wanted)
    )
    .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0];
}

/** Blank ordinary Session already accounted to the folder's Workspace. */
export function pickBlankCandidate(
  rows: SessionRow[],
  folder: string,
  workspaceSessionIds?: readonly string[]
): SessionRow | undefined {
  const wanted = normalizeForCompare(folder);
  const accounted = workspaceSessionIds ? new Set(workspaceSessionIds) : undefined;
  return (
    rows
      .filter(
        (row) =>
          row &&
          row.blank === true &&
          row.origin !== 'subagent' &&
          typeof row.sessionId === 'string' &&
          row.cwd !== undefined &&
          samePath(row.cwd, wanted) &&
          (accounted === undefined || accounted.has(row.sessionId))
      )
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))[0] ??
    undefined
  );
}

/** Resolve symlinks and short names so RPC cwd strings compare reliably. */
export function canonicalPath(directory: string): string {
  try {
    return fs.realpathSync.native(directory);
  } catch {
    try {
      return fs.realpathSync(directory);
    } catch {
      return path.resolve(directory);
    }
  }
}

/** Compare two directory strings using platform path rules and real paths. */
export function samePath(left: string, right: string): boolean {
  if (normalizeForCompare(left) === normalizeForCompare(right)) return true;
  try {
    return (
      normalizeForCompare(fs.realpathSync.native(left)) ===
      normalizeForCompare(fs.realpathSync.native(right))
    );
  } catch {
    return false;
  }
}

function normalizeForCompare(directory: string): string {
  let value = directory.trim();
  if (value.length > 1 && /[\\/]$/.test(value) && !/^[A-Za-z]:[\\/]$/.test(value)) {
    value = value.replace(/[\\/]+$/, '');
  }
  value = path.normalize(value);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** The folder a VS Code window should work in (first root, as documented). */
export function firstWorkspaceFolder(
  folders: readonly { uri: { fsPath: string }; name: string }[] | undefined
): string | undefined {
  return folders && folders.length > 0 ? folders[0].uri.fsPath : undefined;
}
