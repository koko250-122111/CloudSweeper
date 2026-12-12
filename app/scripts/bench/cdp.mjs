/**
 * app/scripts/bench/cdp.mjs
 * 零依赖 CDP 客户端（结构提炼自 app/tools/cdp-probe.mjs，已在该文件验证过）。
 * 用途：M0 测量脚本驱动浏览器取 first-frame / reviewable / 四项内存。
 */

function defaultMatch(target) {
  const url = target.url ?? "";
  return url.startsWith("http://") || url.startsWith("https://") || url === "about:blank";
}

/**
 * match 用于过滤 page target：默认只接受 http(s) 与 about:blank，
 * 跳过 edge://sync-confirmation-dialog 之类的内置页面，避免连错 target。
 */
export async function connect(port = 9333, match = defaultMatch) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const page = list.find((t) => t.type === "page" && match(t));
  if (!page) throw new Error(`no matching page target on port ${port}`);

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();
  const listeners = new Map();

  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", () => reject(new Error("cdp websocket error")), { once: true });
  });

  ws.addEventListener("message", (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id) {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) entry.reject(new Error(msg.error.message));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.method) {
      for (const cb of listeners.get(msg.method) ?? []) cb(msg.params);
    }
  });

  function send(method, params = {}, timeoutMs = 5000) {
    const id = nextId++;
    ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`timeout ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
    });
  }

  function on(event, cb) {
    const arr = listeners.get(event) ?? [];
    arr.push(cb);
    listeners.set(event, arr);
    return () => {
      const current = listeners.get(event) ?? [];
      const index = current.indexOf(cb);
      if (index >= 0) current.splice(index, 1);
    };
  }

  async function evaluate(expression) {
    const res = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "evaluate failed");
    }
    return res.result.value;
  }

  function close() {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("closed"));
    }
    pending.clear();
    ws.close();
  }

  return { send, on, evaluate, close };
}
