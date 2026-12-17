import { lstat, readdir, readFile, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';

const idPattern = /^session-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const entryPattern = /^(\d+)-[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}__(session-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;

export class TrashRefused extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function refuse(status, code) {
  throw new TrashRefused(status, code);
}

async function pathsFor(persistence) {
  if (typeof persistence?.root !== 'string' || !isAbsolute(persistence.root)) {
    refuse(409, 'unsupported-storage');
  }
  const root = await realpath(persistence.root);
  const home = dirname(root);
  return {
    root,
    trashRoot: join(home, '.session-trash'),
    cacheRoot: join(home, 'storages', 'session_projcache', 'sessions'),
  };
}

async function checkedDirectory(path, parent) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) refuse(409, 'unsafe-trash-entry');
  const canonical = await realpath(path);
  if (canonical !== path) refuse(409, 'unsafe-trash-entry');
  if (parent) {
    const rel = relative(parent, canonical);
    if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || rel.split(sep).length !== 1) {
      refuse(409, 'unsafe-trash-entry');
    }
  }
  return canonical;
}

async function validateSessionLog(path) {
  const entries = await readdir(path, { withFileTypes: true });
  const logs = entries.filter(entry => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(entry.name));
  if (!logs.length || logs.some(entry => !entry.isFile() || entry.isSymbolicLink()) ||
      entries.some(entry => entry.isSymbolicLink())) {
    refuse(409, 'unsafe-trash-entry');
  }
}

async function cacheFor(cacheRoot, id) {
  const path = join(cacheRoot, id + '.json');
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink()) return {};
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return {};
    return {};
  }
}

function displayItem(group, entry, cache) {
  const match = entryPattern.exec(entry);
  const id = match[2];
  const deletedAt = Number(match[1]);
  const title = cache.title || cache.header?.title || cache.session?.title || cache.displayTitle;
  const workspace = cache.cwd || cache.workspace?.path || group;
  return {
    id,
    entry,
    group,
    title: typeof title === 'string' && title.trim() ? title : id,
    workspace: typeof workspace === 'string' ? workspace : group,
    deletedAt: Number.isFinite(deletedAt) ? deletedAt : null,
  };
}

export async function listTrash(persistence) {
  const { trashRoot, cacheRoot } = await pathsFor(persistence);
  let rootInfo;
  try {
    rootInfo = await lstat(trashRoot);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink() || await realpath(trashRoot) !== trashRoot) {
    refuse(409, 'unsafe-trash-root');
  }

  const result = [];
  for (const groupItem of await readdir(trashRoot, { withFileTypes: true })) {
    if (!groupItem.isDirectory() || groupItem.isSymbolicLink() || groupItem.name === '.' || groupItem.name === '..') continue;
    const groupPath = join(trashRoot, groupItem.name);
    try { await checkedDirectory(groupPath, trashRoot); } catch { continue; }
    for (const entryItem of await readdir(groupPath, { withFileTypes: true })) {
      if (!entryItem.isDirectory() || entryItem.isSymbolicLink()) continue;
      const match = entryPattern.exec(entryItem.name);
      if (!match || !idPattern.test(match[2])) continue;
      const entryPath = join(groupPath, entryItem.name);
      try {
        await checkedDirectory(entryPath, groupPath);
        await validateSessionLog(entryPath);
        const cache = await cacheFor(cacheRoot, match[2]);
        result.push(displayItem(groupItem.name, entryItem.name, cache));
      } catch {
        // An invalid or inaccessible entry is omitted; it is never mutated.
      }
    }
  }
  result.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  return result;
}

async function locateEntry(persistence, group, entry) {
  if (typeof group !== 'string' || !group || group === '.' || group === '..' ||
      group.includes('/') || group.includes('\\') ||
      typeof entry !== 'string' || !entryPattern.test(entry)) {
    refuse(400, 'invalid');
  }
  const { root, trashRoot } = await pathsFor(persistence);
  await checkedDirectory(trashRoot);
  const groupPath = join(trashRoot, group);
  await checkedDirectory(groupPath, trashRoot);
  const entryPath = join(groupPath, entry);
  await checkedDirectory(entryPath, groupPath);
  const match = entryPattern.exec(entry);
  return { root, trashRoot, group, groupPath, entryPath, id: match[2] };
}

async function assertInactive(sessions, agents, id) {
  if (sessions?.get(id) || agents?.get(id)) refuse(409, 'live-session');
}

async function readDeleteMetadata(groupPath, entry, id) {
  const path = join(groupPath, entry + '.meta.json');
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return null; // Legacy backup: retain old restore behavior.
    throw error;
  }
  if (!info.isFile() || info.isSymbolicLink()) refuse(409, 'unsafe-trash-entry');
  let metadata;
  try {
    metadata = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    refuse(409, 'unsafe-trash-entry');
  }
  if (metadata?.id !== id || typeof metadata.wasGrouped !== 'boolean') {
    refuse(409, 'unsafe-trash-entry');
  }
  return { path, wasGrouped: metadata.wasGrouped };
}

export async function restoreTrash(ctx, group, entry) {
  const { workspaceRegistry, sessions, agents } = ctx;
  const persistence = ctx.sessionPersistence ?? ctx.persistence;
  const located = await locateEntry(persistence, group, entry);
  const { root, entryPath, id } = located;
  await assertInactive(sessions, agents, id);
  await validateSessionLog(entryPath);
  const metadata = await readDeleteMetadata(located.groupPath, entry, id);

  const targetGroup = join(root, group);
  await checkedDirectory(targetGroup, root);
  const target = join(targetGroup, id);
  try {
    await lstat(target);
    refuse(409, 'target-exists');
  } catch (error) {
    if (error instanceof TrashRefused) throw error;
    if (error.code !== 'ENOENT') throw error;
  }

  await rename(entryPath, target);
  try {
    const stat = await persistence.stat(id);
    if (stat?.header?.id !== id) refuse(409, 'restore-validation-failed');

    // New backups carry the original grouping state. An ungrouped session is
    // restored to its original persistence directory without being attached
    // to a workspace just because its cwd happens to match one.
    if (metadata?.wasGrouped !== false) {
      if (typeof stat.header.cwd !== 'string' || !stat.header.cwd) {
        refuse(409, 'restore-validation-failed');
      }
      const cwd = await realpath(stat.header.cwd);
      const workspaces = workspaceRegistry.list();
      const workspace = await (async () => {
        for (const candidate of workspaces) {
          try {
            if (await realpath(candidate.path) === cwd) return candidate;
          } catch {
            // Skip workspace paths that are no longer available.
          }
        }
        return undefined;
      })();
      if (!workspace || typeof workspace.attachSession !== 'function') {
        refuse(409, 'workspace-not-found');
      }
      await workspace.attachSession(id);
    }

    // The marker is only needed while the session is in the trash.
    if (metadata) await rm(metadata.path, { force: false });
  } catch (error) {
    await rename(target, entryPath).catch(() => {});
    throw error;
  }
  return { ok: true, id };
}

export async function deleteTrash(ctx, group, entry) {
  const located = await locateEntry(ctx.sessionPersistence ?? ctx.persistence, group, entry);
  await assertInactive(ctx.sessions, ctx.agents, located.id);
  await rm(located.entryPath, { recursive: true, force: false });
  // Metadata is a sibling sidecar, not part of the session payload.
  const sidecar = join(located.groupPath, entry + '.meta.json');
  try {
    const info = await lstat(sidecar);
    if (info.isFile() && !info.isSymbolicLink()) await rm(sidecar, { force: false });
  } catch {
    // The backup is already permanently deleted; sidecar cleanup is best effort.
  }
  return { ok: true, id: located.id };
}

export async function emptyTrash(ctx) {
  const items = await listTrash(ctx.sessionPersistence);
  let deleted = 0;
  const failed = [];
  for (const item of items) {
    try {
      await deleteTrash(ctx, item.group, item.entry);
      deleted++;
    } catch {
      failed.push({ id: item.id, title: item.title });
    }
  }
  return { ok: failed.length === 0, deleted, failed };
}
