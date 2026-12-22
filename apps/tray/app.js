import { IpcClient, formatUsd } from "./ipc-client.js";

const $ = (id) => document.getElementById(id);
const client = new IpcClient();
let state = null;
let stream = null;
let editing = false;

const PAUSED = {
  schedule: "Waiting for sharing hours",
  owner_active: "Paused while in use",
  unknown_idle: "Paused. This computer can’t tell when it’s idle. Choose “No wait” below to share.",
  manual: "Paused",
};

function statusOf(next) {
  if (next.paused_reason) return { text: PAUSED[next.paused_reason] ?? "Paused", tone: "" };
  return next.online ? { text: "Ready", tone: "on" } : { text: "Not connected", tone: "bad" };
}

function showStatus(text, tone = "") {
  $("status").textContent = text;
  $("status").className = tone;
}

function renderPool(pool) {
  $("no-pool").hidden = Boolean(pool);
  $("pool").hidden = !pool;
  if (!pool) return;
  $("pool-name").textContent = pool.name;
  $("pool-about").textContent = `${pool.members} ${pool.members === 1 ? "person" : "people"}, ${pool.online_hosts} of ${pool.hosts.length} computers on`;
  $("pool-computers").replaceChildren(
    ...pool.hosts
      .filter((host) => host.revoked_at == null)
      .map((host) => {
        const row = document.createElement("li");
        const name = document.createElement("span");
        const power = document.createElement("span");
        name.textContent = host.hostname || "Computer";
        power.textContent = host.online ? "On" : "Off";
        power.className = host.online ? "" : "soft";
        row.append(name, power);
        return row;
      }),
  );
  $("copy").hidden = !pool.invite_url;
}

function renderHours(next) {
  if (editing) return;
  const idle = String(next.idle?.pause_after_minutes ?? 0);
  if (![...$("idle").options].some((option) => option.value === idle)) $("idle").add(new Option(`${idle} minutes`, idle));
  $("windows").value = (next.schedule?.windows ?? []).join("\n");
  $("idle").value = idle;
  $("autostart").checked = next.autostart === true;
}

function render(next) {
  state = next;
  const status = statusOf(next);
  showStatus(status.text, status.tone);
  $("details").hidden = false;
  $("toggle").hidden = false;
  $("toggle").textContent = next.paused_reason === "manual" ? "Resume" : "Pause";
  $("today").textContent = next.jobs_today.toLocaleString("en-US");
  $("earned").textContent = formatUsd(next.earnings_today_microusd);
  $("running").textContent = next.jobs_in_flight.toLocaleString("en-US");
  $("model").textContent = next.model ? `Running ${next.model}` : "";
  renderPool(next.pool);
  renderHours(next);
}

function showError(err) {
  $("toggle").hidden = true;
  showStatus(err instanceof TypeError ? "NeuronPool not running. Run neuronpool serve." : err.message, "bad");
}

async function refresh() {
  try {
    await client.connect();
    render(await client.state());
    if (!stream || stream.closed) stream = client.events((event, data) => event === "state" && render(data));
  } catch (err) {
    showError(err);
  }
}

$("toggle").addEventListener("click", async () => {
  try {
    render(await (state?.paused_reason === "manual" ? client.resume() : client.pause()));
  } catch (err) {
    showError(err);
  }
});

$("copy").addEventListener("click", async () => {
  const copied = await navigator.clipboard.writeText(state.pool.invite_url).then(
    () => true,
    () => false,
  );
  $("copy").textContent = copied ? "Copied" : state.pool.invite_url;
  if (copied) setTimeout(() => ($("copy").textContent = "Copy invite link"), 1600);
});

$("hours").addEventListener("input", () => {
  editing = true;
  $("saved").textContent = "";
});

$("hours").addEventListener("submit", async (event) => {
  event.preventDefault();
  const autostart = $("autostart").checked;
  try {
    const next = await client.config({
      schedule: {
        windows: $("windows").value.split("\n").map((line) => line.trim()).filter(Boolean),
        paused: state?.schedule?.paused === true,
      },
      idle: { pause_after_minutes: Number($("idle").value) || null },
      ...(autostart === (state?.autostart === true) ? {} : { autostart }),
    });
    editing = false;
    render(next);
    $("saved").textContent = "Saved.";
  } catch (err) {
    $("saved").textContent = err.message;
  }
});

await refresh();
setInterval(() => void refresh(), 15_000);
