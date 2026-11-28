'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  pickBlankCandidate,
  pickLiveCandidate,
  pickResumeCandidate,
  resolveSessionForFolder,
  samePath
} = require('../out/session');

let folder;
let otherFolder;

test.before(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-folder-'));
  otherFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-other-'));
});

test.after(() => {
  fs.rmSync(folder, { recursive: true, force: true });
  fs.rmSync(otherFolder, { recursive: true, force: true });
});

function row(overrides) {
  return {
    updatedAt: 0,
    blank: false,
    cwd: folder,
    ...overrides
  };
}

function fakeApi({ rows = [], workspace, createError } = {}) {
  const calls = { list: 0, createWorkspace: [], createSession: [] };
  return {
    calls,
    async listSessions() {
      calls.list += 1;
      return rows;
    },
    async createWorkspace(directory) {
      calls.createWorkspace.push(directory);
      if (createError) throw createError;
      return workspace ?? { workspaceId: 'workspace-1', sessionIds: [] };
    },
    async createSession(request) {
      calls.createSession.push(request);
      return { sessionId: request.sessionId ?? 'session-created' };
    }
  };
}

test('pickResumeCandidate selects the newest non-blank ordinary chat in the folder', () => {
  const rows = [
    row({ sessionId: 'old', updatedAt: 10 }),
    row({ sessionId: 'newest', updatedAt: 40 }),
    row({ sessionId: 'blank', updatedAt: 90, blank: true }),
    row({ sessionId: 'subagent', updatedAt: 80, origin: 'subagent' }),
    row({ sessionId: 'live-elsewhere', updatedAt: 120, agentAvailable: true }),
    row({ sessionId: 'other-folder', updatedAt: 100, cwd: otherFolder }),
    row({ sessionId: 'no-cwd', updatedAt: 110, cwd: undefined })
  ];
  assert.equal(pickResumeCandidate(rows, folder).sessionId, 'newest');
  assert.equal(pickResumeCandidate([], folder), undefined);
  assert.equal(pickLiveCandidate(rows, folder).sessionId, 'live-elsewhere');
});

test('pickResumeCandidate compares Windows paths case-insensitively', { skip: process.platform !== 'win32' }, () => {
  const rows = [row({ sessionId: 'session-a', updatedAt: 1, cwd: folder.toUpperCase() })];
  assert.ok(pickResumeCandidate(rows, folder));
  assert.equal(samePath(folder, folder.toUpperCase()), true);
});

test('pickBlankCandidate requires a blank session accounted to the workspace', () => {
  const rows = [
    row({ sessionId: 'blank-1', blank: true, updatedAt: 5 }),
    row({ sessionId: 'blank-2', blank: true, updatedAt: 9 })
  ];
  assert.equal(
    pickBlankCandidate(rows, folder, ['blank-1'])?.sessionId,
    'blank-1'
  );
  assert.equal(pickBlankCandidate(rows, folder, ['other']), undefined);
  assert.equal(pickBlankCandidate(rows, folder)?.sessionId, 'blank-2');
});

test('resolveSessionForFolder resumes without creating anything', async () => {
  const api = fakeApi({ rows: [row({ sessionId: 'session-resume', updatedAt: 50, projections: { values: { title: 'Existing chat' } } })] });
  const choice = await resolveSessionForFolder(api, folder, { reuse: true });
  assert.deepEqual(choice, {
    sessionId: 'session-resume',
    mode: 'resume',
    title: 'Existing chat',
    updatedAt: 50
  });
  assert.equal(api.calls.createWorkspace.length, 0);
  assert.equal(api.calls.createSession.length, 0);
});

test('resolveSessionForFolder creates a workspace and a fresh session when nothing exists', async () => {
  const api = fakeApi({ rows: [] });
  const choice = await resolveSessionForFolder(api, folder, { reuse: true });
  assert.equal(choice.mode, 'new');
  assert.equal(choice.workspaceId, 'workspace-1');
  assert.match(choice.sessionId, /^session-[0-9a-f-]{36}$/);
  assert.equal(api.calls.createWorkspace.length, 1);
  assert.equal(api.calls.createWorkspace[0], fs.realpathSync.native(folder));
  assert.equal(api.calls.createSession.length, 1);
  assert.equal(api.calls.createSession[0].workspaceId, 'workspace-1');
});

test('resolveSessionForFolder reuses an existing blank session in the workspace', async () => {
  const api = fakeApi({
    rows: [row({ sessionId: 'session-blank', blank: true, updatedAt: 7 })],
    workspace: { workspaceId: 'workspace-9', sessionIds: ['session-blank'] }
  });
  const choice = await resolveSessionForFolder(api, folder, { reuse: true });
  assert.equal(choice.sessionId, 'session-blank');
  assert.equal(choice.mode, 'new');
  assert.equal(api.calls.createSession[0].sessionId, 'session-blank');
});

test('forceNew ignores both an existing chat and a reusable blank', async () => {
  const api = fakeApi({
    rows: [
      row({ sessionId: 'session-resume', updatedAt: 50 }),
      row({ sessionId: 'session-blank', blank: true, updatedAt: 60 })
    ],
    workspace: { workspaceId: 'w', sessionIds: ['session-blank'] }
  });
  const choice = await resolveSessionForFolder(api, folder, { reuse: true, forceNew: true });
  assert.equal(choice.mode, 'new');
  assert.notEqual(choice.sessionId, 'session-resume');
  assert.notEqual(choice.sessionId, 'session-blank');
  assert.equal(api.calls.createWorkspace.length, 1);
});

test('reuse disabled always starts a new chat', async () => {
  const api = fakeApi({ rows: [row({ sessionId: 'session-resume', updatedAt: 50 })] });
  const choice = await resolveSessionForFolder(api, folder, { reuse: false });
  assert.equal(choice.mode, 'new');
  assert.notEqual(choice.sessionId, 'session-resume');
});

test('resolveSessionForFolder skips a chat that is live in another process', async () => {
  const api = fakeApi({ rows: [row({ sessionId: 'session-live', updatedAt: 70, agentAvailable: true })] });
  const choice = await resolveSessionForFolder(api, folder, { reuse: true });
  assert.equal(choice.mode, 'new');
  assert.equal(choice.skippedLive, true);
  assert.notEqual(choice.sessionId, 'session-live');
  assert.equal(api.calls.createWorkspace.length, 1);
});

test('a failed session list still creates a folder workspace', async () => {
  const logs = [];
  const api = fakeApi({ rows: [] });
  api.listSessions = async () => {
    throw new Error('listing unavailable');
  };
  const choice = await resolveSessionForFolder(api, folder, {
    reuse: true,
    log: (line) => logs.push(line)
  });
  assert.equal(choice.mode, 'new');
  assert.ok(logs.some((line) => line.includes('listing unavailable')));
});

test('workspace creation errors propagate to the caller', async () => {
  const api = fakeApi({ rows: [], createError: new Error('workspace failed') });
  await assert.rejects(
    resolveSessionForFolder(api, folder, { reuse: true }),
    /workspace failed/
  );
});

