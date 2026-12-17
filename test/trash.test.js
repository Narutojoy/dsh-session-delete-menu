import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, test } from 'node:test';
import { deleteTrash, emptyTrash, listTrash, restoreTrash, TrashRefused } from '../trash.js';

const fixtures = [];
const sessionId = () => 'session-' + randomUUID();

async function fixture(count = 1) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-trash-test-'));
  fixtures.push(home);
  const root = join(home, 'sessions');
  const workspacePath = join(home, 'project');
  const group = '--project--';
  const trashRoot = join(home, '.session-trash');
  const cacheRoot = join(home, 'storages', 'session_projcache', 'sessions');
  await Promise.all([
    mkdir(join(root, group), { recursive: true }),
    mkdir(workspacePath, { recursive: true }),
    mkdir(join(trashRoot, group), { recursive: true }),
    mkdir(cacheRoot, { recursive: true }),
  ]);

  const items = [];
  for (let i = 0; i < count; i++) {
    const id = sessionId();
    const entry = Date.now() + i + '-' + randomUUID() + '__' + id;
    const entryPath = join(trashRoot, group, entry);
    await mkdir(entryPath);
    await writeFile(join(entryPath, 'session.v4.jsonl.zstd'), 'fixture');
    await writeFile(join(cacheRoot, id + '.json'), JSON.stringify({ title: '测试对话 ' + i, cwd: workspacePath }));
    items.push({ id, entry, group, entryPath });
  }

  const persistence = {
    root,
    async stat(id) {
      const path = join(root, group, id, 'session.v4.jsonl.zstd');
      try {
        await readdir(join(root, group, id));
        return { header: { id, cwd: workspacePath }, location: { kind: 'jsonl', path } };
      } catch (error) {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    },
  };
  const attached = [];
  const ctx = {
    sessionPersistence: persistence,
    persistence,
    workspaceRegistry: {
      list: () => [{ path: workspacePath, attachSession: async id => { attached.push(id); } }],
    },
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
  };
  return { home, root, workspacePath, group, trashRoot, items, persistence, ctx, attached };
}

afterEach(async () => {
  await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

test('lists backups and uses the session cache title and workspace', async () => {
  const f = await fixture();
  const items = await listTrash(f.persistence);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, f.items[0].id);
  assert.equal(items[0].title, '测试对话 0');
  assert.equal(items[0].workspace, f.workspacePath);
});

test('restores to the original session directory and reattaches the same id', async () => {
  const f = await fixture();
  const item = f.items[0];
  const result = await restoreTrash(f.ctx, item.group, item.entry);
  assert.equal(result.id, item.id);
  assert.deepEqual(f.attached, [item.id]);
  await readdir(join(f.root, item.group, item.id));
  await assert.rejects(readdir(item.entryPath), { code: 'ENOENT' });
});

test('refuses to overwrite an existing session and keeps the backup', async () => {
  const f = await fixture();
  const item = f.items[0];
  await mkdir(join(f.root, item.group, item.id), { recursive: true });
  await assert.rejects(
    restoreTrash(f.ctx, item.group, item.entry),
    error => error instanceof TrashRefused && error.code === 'target-exists',
  );
  await readdir(item.entryPath);
  assert.deepEqual(f.attached, []);
});

test('permanently deletes only the selected backup directory', async () => {
  const f = await fixture(2);
  const selected = f.items[0];
  await deleteTrash(f.ctx, selected.group, selected.entry);
  await assert.rejects(readdir(selected.entryPath), { code: 'ENOENT' });
  await readdir(f.items[1].entryPath);
});

test('empty removes all recognized backups', async () => {
  const f = await fixture(2);
  const result = await emptyTrash(f.ctx);
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 2);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(await listTrash(f.persistence), []);
});
