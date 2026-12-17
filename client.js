window.__ModuleLoader__.load({
  id: 'dsh-session-delete-menu',
  factory: require => ({
    name: 'session-delete-menu-client',
    inject: ['contextMenus', 'slots'],
    apply(ctx) {
      const { createElement: h, useEffect, useRef, useState, useSyncExternalStore } = require('react');
      const listeners = new Set();
      let target = null;
      const setTarget = next => { target = next; for (const listener of listeners) listener(); };
      const subscribe = listener => { listeners.add(listener); return () => listeners.delete(listener); };
      const failure = {
        busy: '这条对话仍有任务或被其他窗口占用。请等任务结束后再试。',
        'live-session': '当前无法安全关闭这条对话，请重启 DSH 后再试。',
        'not-found': '找不到这条对话。它可能已被移走。',
        'unsupported-storage': '当前存储格式不支持删除这条对话。',
        forbidden: '当前连接没有删除权限。',
      };
      function Confirm({ item }) {
        const dialog = useRef(null);
        const sending = useRef(false);
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState('');
        const cancel = () => { if (!sending.current) setTarget(null); };
        useEffect(() => {
          const element = dialog.current;
          element.showModal();
          return () => element.close();
        }, []);
        async function remove() {
          if (sending.current) return;
          sending.current = true;
          setBusy(true);
          setError('');
          try {
            const res = await fetch('/_dsh-session-delete-menu?id=' + encodeURIComponent(item.sessionId), {
              method: 'POST', credentials: 'same-origin', headers: { 'x-dsh-session-delete': 'confirmed' },
            });
            const data = await res.json().catch(() => ({ code: res.status === 401 || res.status === 403 ? 'forbidden' : 'failed' }));
            if (!res.ok || data.ok !== true) throw Error(failure[data.code] ?? '删除失败，请重试。');
            setTarget(null);
            ctx.contextMenus.notify('对话已删除，记录已移到本地备份。', true);
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : '删除失败，请重试。');
          } finally {
            sending.current = false;
            setBusy(false);
          }
        }
        return h('dialog', { ref: dialog, className: 'dsh-delete-confirm', 'aria-labelledby': 'dsh-delete-title',
          'aria-describedby': 'dsh-delete-desc', onCancel: event => { event.preventDefault(); cancel(); } },
          h('style', null, css),
          h('h2', { id: 'dsh-delete-title' }, '删除对话？'),
          h('p', { id: 'dsh-delete-desc' }, '“' + (item.displayTitle || '未命名对话') + '”将从列表移除，记录会保留在本地备份中。工作区文件不受影响。'),
          error && h('p', { role: 'alert', className: 'dsh-delete-error' }, error),
          h('div', { className: 'dsh-delete-actions' },
            h('button', { type: 'button', autoFocus: true, disabled: busy, onClick: cancel }, '取消'),
            h('button', { type: 'button', className: 'dsh-delete-button', disabled: busy, onClick: remove }, busy ? '删除中…' : '删除对话')));
      }
      function Overlay() {
        const item = useSyncExternalStore(subscribe, () => target);
        return item ? h(Confirm, { key: item.sessionId, item }) : null;
      }
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay', id: 'session-delete-menu.confirm',
      }, Overlay));
      ctx.effect(() => ctx.contextMenus.register({
        id: 'session-delete-menu', target: 'session', order: 900,
        resolve: item => /^session-[\da-f-]{36}$/i.test(item.sessionId) ? [{
          id: 'dsh-delete-session', label: '删除对话', danger: true, separatorBefore: true, afterContent: true,
          run: () => { if (!target) setTarget(item); },
        }] : [],
      }));
      const PANEL = 'dsh-session-trash';
      function TrashIcon(props) {
        const size = props && props.size || 18;
        return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: 'M3 6h18' }), h('path', { d: 'M8 6V4h8v2' }),
          h('path', { d: 'M19 6l-1 14H6L5 6' }), h('path', { d: 'M10 11v5M14 11v5' }));
      }
      function trashFailure(code) {
        const messages = {
          'unsafe-trash-root': '回收站目录不安全，已停止操作。',
          'unsafe-trash-entry': '备份目录结构异常，已停止操作。',
          'target-exists': '原会话位置已经存在同 ID 会话。为避免覆盖，恢复已取消。',
          'workspace-not-found': '找不到原工作区，备份仍保留在回收站中。',
          'restore-validation-failed': '恢复后的会话校验失败，已尝试放回回收站。',
          'live-session': '该会话当前处于打开状态，不能操作这份备份。',
          'unsupported-storage': '当前存储格式不支持此操作。',
          'invalid': '请求参数无效。',
          'busy': '另一项回收站操作正在进行，请稍后重试。',
        };
        return messages[code] || '回收站操作失败，请检查 Harness 日志后重试。';
      }
      function TrashPanel() {
        const [items, setItems] = useState([]);
        const [loading, setLoading] = useState(false);
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState('');
        const [notice, setNotice] = useState('');
        const [confirm, setConfirm] = useState(null);
        async function refresh() {
          setLoading(true); setError('');
          try {
            const res = await fetch('/_dsh-session-delete-menu?action=list', { credentials: 'same-origin', cache: 'no-store' });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data.ok !== true) throw Error(trashFailure(data.code));
            setItems(Array.isArray(data.items) ? data.items : []);
          } catch (reason) { setError(reason instanceof Error ? reason.message : '读取回收站失败。'); }
          finally { setLoading(false); }
        }
        useEffect(() => { refresh(); }, []);
        async function post(action, item) {
          if (busy) return;
          setBusy(true); setError(''); setNotice('');
          try {
            let url = '/_dsh-session-delete-menu?action=' + encodeURIComponent(action);
            if (item) url += '&group=' + encodeURIComponent(item.group) + '&entry=' + encodeURIComponent(item.entry);
            const res = await fetch(url, { method: 'POST', credentials: 'same-origin', headers: { 'x-dsh-session-delete': 'confirmed' } });
            const data = await res.json().catch(() => ({}));
            if (!res.ok && res.status !== 207) throw Error(trashFailure(data.code));
            if (action === 'restore') {
              setNotice('恢复成功。请重启 Harness，让会话重新载入列表。');
              ctx.contextMenus.notify('对话已恢复，请重启 Harness。', true);
            } else if (action === 'permanent-delete') setNotice('已永久删除这条备份。');
            else setNotice('已永久删除 ' + (data.deleted || 0) + ' 项备份。' + (data.failed?.length ? '另有 ' + data.failed.length + ' 项未能删除。' : ''));
            setConfirm(null);
            await refresh();
          } catch (reason) { setError(reason instanceof Error ? reason.message : '操作失败，请重试。'); }
          finally { setBusy(false); }
        }
        return h('section', { className: 'dsh-trash-panel' },
          h('style', null, trashCss),
          h('header', { className: 'dsh-trash-header' },
            h('div', null, h('h1', null, '回收站'), h('p', null, '已删除的对话备份保存在本机，不会自动清理。')),
            h('div', { className: 'dsh-trash-toolbar' },
              h('button', { type: 'button', disabled: loading || busy, onClick: refresh }, loading ? '刷新中…' : '刷新'),
              h('button', { type: 'button', className: 'dsh-trash-danger', disabled: !items.length || loading || busy, onClick: () => setConfirm({ action: 'empty' }) }, '清空回收站'))),
          notice && h('p', { className: 'dsh-trash-notice', role: 'status' }, notice),
          error && h('p', { className: 'dsh-trash-error', role: 'alert' }, error),
          loading && !items.length ? h('p', { className: 'dsh-trash-empty' }, '正在读取回收站…') :
            !items.length ? h('div', { className: 'dsh-trash-empty' }, '回收站是空的。') :
            h('div', { className: 'dsh-trash-list' }, items.map(item =>
              h('article', { className: 'dsh-trash-item', key: item.group + '/' + item.entry },
                h('div', { className: 'dsh-trash-item-info' },
                  h('strong', null, item.title || item.id),
                  h('span', null, '删除时间：' + (item.deletedAt ? new Date(item.deletedAt).toLocaleString() : '未知')),
                  h('span', null, '原工作区：' + (item.workspace || item.group)),
                  h('code', null, item.id)),
                h('div', { className: 'dsh-trash-item-actions' },
                  h('button', { type: 'button', disabled: busy, onClick: () => post('restore', item) }, '恢复'),
                  h('button', { type: 'button', className: 'dsh-trash-danger', disabled: busy, onClick: () => setConfirm({ action: 'permanent-delete', item }) }, '永久删除'))))),
          confirm && h('div', { className: 'dsh-trash-confirm-backdrop' },
            h('div', { className: 'dsh-trash-confirm', role: 'dialog', 'aria-modal': 'true' },
              h('h2', null, confirm.action === 'empty' ? '清空整个回收站？' : '永久删除这条备份？'),
              h('p', null, confirm.action === 'empty' ? '所有可识别的回收站备份都将被永久删除，无法恢复。' : '“' + (confirm.item?.title || confirm.item?.id || '') + '”将被永久删除，无法恢复。'),
              h('div', { className: 'dsh-trash-confirm-actions' },
                h('button', { type: 'button', disabled: busy, onClick: () => setConfirm(null) }, '取消'),
                h('button', { type: 'button', className: 'dsh-trash-danger', disabled: busy, onClick: () => post(confirm.action, confirm.item) }, busy ? '处理中…' : '确认永久删除')))));
      }
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 7, label: () => '回收站' }, TrashIcon));
      ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL }, TrashPanel));
    },
  }),
});

const css = `
.dsh-delete-confirm{box-sizing:border-box;width:min(calc(100vw - 32px),420px);max-width:100%;padding:22px;border:1px solid var(--dsw-alias-border-default,#dcdcdc);border-radius:16px;color:CanvasText;background:Canvas;box-shadow:0 14px 52px #0004;font:inherit}
.dsh-delete-confirm::backdrop{background:#0005}
.dsh-delete-confirm h2{margin:0 0 10px;font-size:17px;font-weight:600}
.dsh-delete-confirm p{margin:0;font-size:14px;line-height:1.55;overflow-wrap:anywhere}
.dsh-delete-confirm .dsh-delete-error{color:#bd3439;margin-top:10px}
.dsh-delete-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px}
.dsh-delete-actions button{font:inherit;font-size:13px;padding:6px 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-default,#dcdcdc);color:CanvasText;background:Canvas;cursor:pointer}
.dsh-delete-actions button:focus-visible{outline:2px solid #5291ff;outline-offset:2px}
.dsh-delete-actions .dsh-delete-button{border-color:#b82e36;color:white;background:#b82e36}
.dsh-delete-actions button:disabled{cursor:default;opacity:.55}
`;


const trashCss = `
.dsh-trash-panel{box-sizing:border-box;width:100%;height:100%;min-height:0;overflow:auto;padding:24px;color:var(--dsw-alias-text-primary,inherit);font:inherit}
.dsh-trash-header{display:flex;align-items:flex-start;justify-content:space-between;gap:18px;margin-bottom:18px}
.dsh-trash-header h1{margin:0 0 6px;font-size:20px;font-weight:650}
.dsh-trash-header p{margin:0;color:var(--dsw-alias-text-secondary,#888);font-size:13px}
.dsh-trash-toolbar,.dsh-trash-item-actions,.dsh-trash-confirm-actions{display:flex;gap:8px;align-items:center}
.dsh-trash-panel button{font:inherit;font-size:13px;padding:7px 12px;border:1px solid var(--dsw-alias-border-default,#dcdcdc);border-radius:8px;background:var(--dsw-alias-surface,#fff);color:inherit;cursor:pointer}
.dsh-trash-panel button:disabled{opacity:.5;cursor:default}
.dsh-trash-panel .dsh-trash-danger{border-color:#b82e36;color:#b82e36}
.dsh-trash-list{display:flex;flex-direction:column;gap:10px}
.dsh-trash-item{display:flex;justify-content:space-between;align-items:center;gap:16px;padding:14px 16px;border:1px solid var(--dsw-alias-border-default,#ddd);border-radius:12px}
.dsh-trash-item-info{display:flex;flex-direction:column;gap:5px;min-width:0}
.dsh-trash-item-info strong{font-size:14px;overflow-wrap:anywhere}
.dsh-trash-item-info span,.dsh-trash-item-info code{font-size:12px;color:var(--dsw-alias-text-secondary,#888);overflow-wrap:anywhere}
.dsh-trash-item-actions{flex-shrink:0}
.dsh-trash-empty{padding:48px 16px;text-align:center;color:var(--dsw-alias-text-secondary,#888);font-size:14px}
.dsh-trash-notice{padding:10px 12px;border-radius:8px;background:var(--dsw-alias-surface-secondary,#f3f3f3);font-size:13px}
.dsh-trash-error{padding:10px 12px;border-radius:8px;color:#b82e36;background:#b82e3610;font-size:13px}
.dsh-trash-confirm-backdrop{position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:16px;background:#0006}
.dsh-trash-confirm{box-sizing:border-box;width:min(100%,420px);padding:22px;border:1px solid var(--dsw-alias-border-default,#ddd);border-radius:14px;background:var(--dsw-alias-surface,#fff);color:inherit;box-shadow:0 14px 52px #0004}
.dsh-trash-confirm h2{margin:0 0 10px;font-size:17px}
.dsh-trash-confirm p{margin:0;font-size:14px;line-height:1.55}
.dsh-trash-confirm-actions{justify-content:flex-end;margin-top:20px}
@media(max-width:700px){.dsh-trash-panel{padding:16px}.dsh-trash-header,.dsh-trash-item{align-items:stretch;flex-direction:column}.dsh-trash-toolbar{justify-content:flex-start}.dsh-trash-item-actions{justify-content:flex-end}}
`;
