import { lstat, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { deleteTrash, emptyTrash, listTrash, restoreTrash, TrashRefused } from './trash.js';

export const name = 'session-delete-menu';
export const inject = ['webServer', 'workspaceRegistry', 'sessionPersistence', 'sessions', 'agents'];
const route = '/_dsh-session-delete-menu';
const idPattern = /^session-[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;

class Refused extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

function reply(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function locatedDisposer(ctx, sessionId) {
  // rc.5 does not expose disposal of web-owned agents. Use the original
  // lifecycle effect, which drains the writer and releases both registries.
  const label = 'agentLoop.lifecycle(' + sessionId + ')';
  const matches = [];
  for (const runtime of ctx.registry.values()) {
    for (const fiber of runtime.fibers) {
      for (const effect of fiber._disposables ?? []) {
        if (effect[Symbol.for('cordis.effect')]?.label === label) matches.push(effect);
      }
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

async function verifyDir(root, path) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(path)) !== path) {
    throw new Refused(409, 'unsupported-storage');
  }
  const parts = relative(root, path).split(sep);
  if (!parts[0] || parts[0] === '..' || isAbsolute(parts.join(sep))) throw new Refused(409, 'unsupported-storage');
  return parts;
}

async function verifiedPaths(persistence, id, stat) {
  const location = stat?.location;
  if (stat?.header?.id !== id || location?.kind !== 'jsonl' || !isAbsolute(location.path) ||
      !/^session\.v\d+\.jsonl(?:\.zstd)?$/.test(basename(location.path)) ||
      typeof persistence.root !== 'string' || !isAbsolute(persistence.root)) {
    throw new Refused(409, 'unsupported-storage');
  }
  const root = await realpath(persistence.root);
  const source = dirname(resolve(root, relative(persistence.root, location.path)));
  const parts = await verifyDir(root, source);
  if (parts.length !== 2 || parts[1] !== id) throw new Refused(409, 'unsupported-storage');
  const file = join(source, basename(location.path));
  const info = await lstat(file);
  if (!info.isFile() || info.isSymbolicLink()) throw new Refused(409, 'unsupported-storage');
  const home = dirname(root);
  const trash = join(home, '.session-trash');
  const group = join(trash, parts[0]);
  await mkdir(trash, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await verifyDir(home, trash);
  await mkdir(group, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  await verifyDir(trash, group);
  return { source, dest: join(group, Date.now() + '-' + randomUUID() + '__' + id) };
}

function idle(agent) {
  return !agent || (agent.status === 'idle' && agent.phase?.kind === 'idle' && agent.inbox?.hasPending === false);
}

export async function moveSession(ctx, id) {
  const workspaces = ctx.workspaceRegistry.list();
  if (!Array.isArray(workspaces)) throw new Refused(409, 'unsupported-storage');
  // A session in the ungrouped list has no workspace membership. Its durable
  // persistence record is still authoritative, so do not reject it merely
  // because no workspace lists the id.
  const workspace = workspaces.find(item => Array.isArray(item.sessionIds) && item.sessionIds.includes(id));
  if (workspace && typeof workspace.detachSession !== 'function') throw new Refused(409, 'unsupported-storage');
  const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, () => Promise.resolve([]));
  const agent = ctx.agents.get(id);
  if (activity.length || !idle(agent)) throw new Refused(409, 'busy');

  const persistence = ctx.sessionPersistence;
  let stat = await persistence.stat(id);
  const header = ctx.sessions.get(id)?.header ?? stat?.header;
  if (header?.origin === 'subagent' || header?.delegationDepth > 0) throw new Refused(409, 'unsupported-storage');
  if (!header || (!stat?.location && !agent)) throw new Refused(404, 'not-found');
  const dispose = agent && locatedDisposer(ctx, id);
  if ((agent && !dispose) || (!agent && ctx.sessions.get(id))) throw new Refused(409, 'live-session');
  if (agent) {
    if (ctx.agents.get(id) !== agent || !idle(agent)) throw new Refused(409, 'busy');
    // Materialize any deferred data before retiring the agent.
    if (!stat?.location) await ctx.sessions.flush(agent.session);
    if (ctx.agents.get(id) !== agent || !idle(agent)) throw new Refused(409, 'busy');
    await dispose();
    if (ctx.agents.get(id) || ctx.sessions.get(id)) throw new Refused(409, 'live-session');
    stat = await persistence.stat(id);
  }
  const { source, dest } = await verifiedPaths(persistence, id, stat);
  // A write claim prevents moving data still owned by another DSH process.
  // On Windows the claim is a named semaphore, not an open file handle.
  const writer = await persistence.open(id, 'write').catch(error => {
    if (error.name === 'SessionAlreadyOwnedError') throw new Refused(409, 'busy');
    throw error;
  });
  try {
    const current = await persistence.stat(id);
    if (current?.location?.path !== stat.location.path || ctx.sessions.get(id) || ctx.agents.get(id)) {
      throw new Refused(409, 'live-session');
    }
    await rename(source, dest);
    const metadataPath = join(dest, '.dsh-session-delete-meta.json');
    try {
      // Remember whether this session was actually grouped. Restore uses this
      // bit to avoid silently attaching an originally ungrouped session.
      await writeFile(metadataPath, JSON.stringify({ id, wasGrouped: Boolean(workspace) }), { flag: 'wx', mode: 0o600 });
      if (workspace) await workspace.detachSession(id);
    } catch (error) {
      await rm(metadataPath, { force: true }).catch(() => {});
      await rename(dest, source);
      throw error;
    }
  } finally {
    await writer.close();
  }

  for (const method of ['unpinSession', 'unarchiveSession']) {
    try { await ctx.workspaceRegistry[method](id); }
    catch (error) { ctx.logger.warn('Deleted session metadata could not be cleared: ' + String(error)); }
  }
}

export function apply(ctx) {
  if (typeof ctx.webServer?.register !== 'function' || typeof ctx.workspaceRegistry?.list !== 'function' ||
      typeof ctx.sessionPersistence?.stat !== 'function' || typeof ctx.sessionPersistence.open !== 'function' ||
      typeof ctx.sessions?.get !== 'function' || typeof ctx.agents?.get !== 'function') {
    ctx.logger.warn('Session deletion is unavailable: required host capabilities are missing');
    return;
  }
  const deleting = new Set();
  const trashMutating = new Set();
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', auth: 'required', path: route,
    async handler(req, res, peer) {
      const url = new URL(req.url, 'http://localhost');
      const action = url.searchParams.get('action');
      if (peer?.principal?.kind !== 'owner') return reply(res, 403, { code: 'forbidden' });

      if (req.method === 'GET') {
        if (action !== 'list') return reply(res, 400, { code: 'invalid' });
        try {
          const items = await listTrash(ctx.sessionPersistence);
          return reply(res, 200, { ok: true, items });
        } catch (error) {
          if (error instanceof TrashRefused) return reply(res, error.status, { code: error.code });
          ctx.logger.warn('Failed to list session backups: ' + String(error));
          return reply(res, 500, { code: 'failed' });
        }
      }

      if (req.method !== 'POST') return reply(res, 405, { code: 'method' });
      if (req.headers['x-dsh-session-delete'] !== 'confirmed') return reply(res, 403, { code: 'forbidden' });

      // No action preserves the original 0.1.2 delete endpoint for compatibility.
      const operation = action ?? 'delete';
      if (operation === 'delete') {
        const id = url.searchParams.get('id');
        if (!idPattern.test(id ?? '')) return reply(res, 400, { code: 'invalid' });
        if (deleting.has(id)) return reply(res, 409, { code: 'busy' });
        deleting.add(id);
        try {
          await moveSession(ctx, id);
          return reply(res, 200, { ok: true });
        } catch (error) {
          if (error instanceof Refused) return reply(res, error.status, { code: error.message });
          ctx.logger.warn('Failed to move a session to backup: ' + String(error));
          return reply(res, 500, { code: 'failed' });
        } finally { deleting.delete(id); }
      }

      const group = url.searchParams.get('group');
      const entry = url.searchParams.get('entry');
      const lock = operation === 'empty' ? '__empty__' : String(group) + '/' + String(entry);
      if (operation === 'empty' ? trashMutating.size > 0 : (trashMutating.has(lock) || trashMutating.has('__empty__'))) return reply(res, 409, { code: 'busy' });
      trashMutating.add(lock);
      try {
        if (operation === 'restore') {
          const result = await restoreTrash(ctx, group, entry);
          return reply(res, 200, result);
        }
        if (operation === 'permanent-delete') {
          const result = await deleteTrash(ctx, group, entry);
          return reply(res, 200, result);
        }
        if (operation === 'empty') {
          const result = await emptyTrash(ctx);
          return reply(res, result.ok ? 200 : 207, result);
        }
        return reply(res, 400, { code: 'invalid' });
      } catch (error) {
        if (error instanceof TrashRefused) return reply(res, error.status, { code: error.code });
        ctx.logger.warn('Failed to update session backups: ' + String(error));
        return reply(res, 500, { code: 'failed' });
      } finally { trashMutating.delete(lock); }
    },
  }));
}
