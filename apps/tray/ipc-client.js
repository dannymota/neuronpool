export function formatUsd(micro) {
  const n = Number(micro ?? 0) / 1_000_000;
  if (n > 0 && n < 0.01) return "<$0.01";
  return `$${n.toFixed(2)}`;
}

const IPC_ERROR_COPY = {
  loopback_only: "Open this page on the computer that runs NeuronPool.",
  missing_token: "Restart neuronpool serve, then come back.",
  invalid_token: "Restart neuronpool serve, then come back.",
  invalid_body: "Check the hours. Each line looks like mon-fri 22:00-08:00.",
  invalid_config: "Check the hours. Each line looks like mon-fri 22:00-08:00.",
  not_found: "Run neuronpool update, then come back.",
  autostart_failed: "We couldn’t change whether it starts when you sign in.",
};

export function ipcErrorCopy(body, _status) {
  if (body && typeof body.message === "string" && body.message && (body.error === "invalid_config" || body.error === "autostart_failed")) {
    return body.message;
  }
  const code = body && typeof body.error === "string" ? body.error : "";
  return IPC_ERROR_COPY[code] || "NeuronPool on this computer didn’t answer. Restart neuronpool serve.";
}

export class IpcClient {
  constructor() {
    this.url = "";
    this.token = "";
  }

  async connect() {
    const meta = await fetch("/__ipc.json").then((r) => r.json()).catch(() => null);
    if (!meta?.token || !meta?.port) {
      throw new Error("NeuronPool isn’t running here. Run neuronpool serve, then come back.");
    }
    this.url = `http://127.0.0.1:${meta.port}`;
    this.token = meta.token;
    return meta;
  }

  headers() {
    return { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" };
  }

  async request(path, init = {}) {
    const res = await fetch(`${this.url}${path}`, { ...init, headers: { ...this.headers(), ...init.headers } });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(ipcErrorCopy(body, res.status));
    return body;
  }

  state() { return this.request("/state"); }
  pause() { return this.request("/pause", { method: "POST" }); }
  resume() { return this.request("/resume", { method: "POST" }); }
  config(patch) { return this.request("/config", { method: "POST", body: JSON.stringify(patch) }); }

  events(onEvent) {
    if (!this.url || !this.token) return null;
    const ac = new AbortController();
    const handle = { closed: false, close: () => ac.abort() };
    (async () => {
      const res = await fetch(`${this.url}/events`, { headers: this.headers(), signal: ac.signal });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const parts = buf.split("\n\n");
        buf = parts.pop() ?? "";
        for (const block of parts) {
          const ev = /event:\s*(\w+)/.exec(block)?.[1];
          const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
          if (ev && dataLine) onEvent(ev, JSON.parse(dataLine.slice(5).trim()));
        }
      }
    })()
      .catch(() => {})
      .finally(() => { handle.closed = true; });
    return handle;
  }
}
