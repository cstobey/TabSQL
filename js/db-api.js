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

// Pings keep the service worker alive while the sidebar is open (see background.js).
(function keepAlive() {
  const port  = chrome.runtime.connect({ name: 'keepalive' });
  const timer = setInterval(() => port.postMessage(0), 20000);
  port.onDisconnect.addListener(() => { clearInterval(timer); setTimeout(keepAlive, 1000); });
})();
