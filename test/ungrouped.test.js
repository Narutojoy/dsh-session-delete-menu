import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { moveSession } from '../index.js';
import { restoreTrash } from '../trash.js';

const fixtures = [];

async function fixture(grouped) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ungrouped-test-'));
  fixtures.push(home);
  const root = join(home, 'sessions');
  const workspacePath = join(home, 'project');
  const group = '--project--';
  const id = 'session-' + randomUUID();
  const sessionDir = join(root, group, id);
  const logPath = join(sessionDir, 'session.v4.jsonl.zstd');
  await mkdir(sessionDir, { recursive: true });
  await mkdir(workspacePath, { recursive: true });
  await writeFile(logPath, 'session fixture');

  const persistence = {
    root,
    async stat(requestedId) {
      if (requestedId !== id) return undefined;
      try {
        await readFile(logPath);
        return { header: { id, cwd: workspacePath }, location: { kind: 'jsonl', path: logPath } };
      } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async open() { return { close: async () => {} }; },
  };
  const detached = [];
  const attached = [];
  const workspace = {
    path: workspacePath,
    sessionIds: grouped ? [id] : [],
    async detachSession(sessionId) { detached.push(sessionId); },
    async attachSession(sessionId) { attached.push(sessionId); },
  };
  const ctx = {
    sessionPersistence: persistence,
    persistence,
    workspaceRegistry: { list: () => grouped ? [workspace] : [] },
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    waterfall: async () => [],
    logger: { warn() {} },
  };
  return { home, root, group, id, sessionDir, logPath, persistence, ctx, detached, attached };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

test('deletes an ungrouped session using its verified persistence location', async () => {
  const f = await fixture(false);
  await moveSession(f.ctx, f.id);

  await assert.rejects(readFile(f.logPath), { code: 'ENOENT' });
  const trashGroup = join(f.home, '.session-trash', f.group);
  const [entry] = await readdir(trashGroup);
  const marker = JSON.parse(await readFile(join(trashGroup, entry, '.dsh-session-delete-meta.json'), 'utf8'));
  assert.deepEqual(marker, { id: f.id, wasGrouped: false });
  assert.deepEqual(f.detached, []);
});

test('restores an ungrouped session without attaching it to a workspace', async () => {
  const f = await fixture(false);
  await moveSession(f.ctx, f.id);

  const trashGroup = join(f.home, '.session-trash', f.group);
  const [entry] = await readdir(trashGroup);
  const result = await restoreTrash(f.ctx, f.group, entry);

  assert.deepEqual(result, { ok: true, id: f.id });
  await readFile(f.logPath);
  assert.deepEqual(f.attached, []);
});

test('keeps workspace detach and reattach for grouped sessions', async () => {
  const f = await fixture(true);
  await moveSession(f.ctx, f.id);
  assert.deepEqual(f.detached, [f.id]);

  const trashGroup = join(f.home, '.session-trash', f.group);
  const [entry] = await readdir(trashGroup);
  const result = await restoreTrash(f.ctx, f.group, entry);

  assert.deepEqual(result, { ok: true, id: f.id });
  assert.deepEqual(f.attached, [f.id]);
  await readFile(f.logPath);
});
