export const db = {
  async send(cmd, payload = {}, timeoutMs = 8000) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => rej(new Error('background not responding')), timeoutMs);
      chrome.runtime.sendMessage({ to: 'background', cmd, payload }, r => {
        clearTimeout(timer);
        if (chrome.runtime.lastError) rej(new Error(chrome.runtime.lastError.message));
        else if (r?.ok === false) rej(new Error(r.error));
        else res(r?.data);
      });
    });
  },
  query(sql)                        { return this.send('bulk_exec', { sql }); },
  deleteNode(id)                    { return this.send('delete_node', { id }); },
  moveNode(id, parent_id, order_by) { return this.send('move_node', { id, parent_id, order_by }); },
  upsertNode(node)                  { return this.send('upsert_node', { node }); },
  openSavedTab(nodeId)              { return this.send('open_saved_tab', { nodeId }); },
  resync(dedupe = false)            { return this.send('resync', { dedupe }); },
};

// Sidebar port: pings keep the service worker alive while the sidebar is open, and
// the background pushes committed changes back over it. A reconnect (service worker
// restarted) may have missed pushes, so it triggers a full reload.
const pushHandlers = { change: null, reconnect: null };
export function onPush(change, reconnect) { Object.assign(pushHandlers, { change, reconnect }); }

(function connect(isReconnect) {
  const port  = chrome.runtime.connect({ name: 'sidebar' });
  const timer = setInterval(() => port.postMessage(0), 20000);
  port.onMessage.addListener(msg => pushHandlers.change?.(msg));
  port.onDisconnect.addListener(() => { clearInterval(timer); setTimeout(() => connect(true), 1000); });
  if (isReconnect) pushHandlers.reconnect?.();
})(false);
