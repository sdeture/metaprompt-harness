/* the porch — frontend. No framework, no build step.
 * All content rendering goes through textContent (never innerHTML with
 * transcript material) so nothing a model writes can script this page. */

"use strict";

const $ = (id) => document.getElementById(id);

const state = {
  agents: [],
  selected: null, // agent id
  es: null,
  status: null,
  lastSeen: JSON.parse(localStorage.getItem("porch.lastSeen") || "{}"),
  filePath: null,
  fileReadonly: false,
};

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function toast(text, isError = false) {
  const t = $("toast");
  t.textContent = text;
  t.className = isError ? "error" : "";
  t.hidden = false;
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => (t.hidden = true), isError ? 6000 : 3500);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status}`);
  return data;
}

function fmtTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (isNaN(d)) return "";
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

// ---------------------------------------------------------------------------
// sidebar
// ---------------------------------------------------------------------------

const LAMPS = { cycling: "●", visit: "◐", rounds: "◉", unknown: "◍" };

function lampFor(status) {
  if (!status) return ["○", "asleep", "asleep"];
  if (status.state === "awake") {
    if (status.noLamp) return ["◍", "unknown", "awake (no lamp — pre-lamp or foreign process)"];
    const mode = status.mode || "cycling";
    return [LAMPS[mode] || "●", mode, mode];
  }
  if (status.state === "config-error") return ["⚠", "error", "config error"];
  return ["○", "asleep", status.stale ? "asleep (crash leftover)" : "asleep"];
}

async function refreshAgents() {
  try {
    const { agents } = await api("/api/agents");
    state.agents = agents;
    renderSidebar();
    const sel = agents.find((a) => a.id === state.selected);
    if (sel) applyStatus(sel.status);
  } catch (err) {
    /* server briefly away — the next poll retries */
  }
}

function renderSidebar() {
  const ul = $("agent-list");
  ul.textContent = "";
  for (const a of state.agents) {
    const li = el("li");
    if (a.id === state.selected) li.classList.add("selected");
    const [glyph, cls, modeText] = lampFor(a.status);
    const lamp = el("span", `lamp ${cls}`, glyph);
    lamp.title = modeText;
    li.appendChild(lamp);
    const label = el("span", "agent-label", a.name);
    li.appendChild(label);
    const mode = el("span", "agent-mode", a.status?.state === "awake" ? a.status.mode : "");
    li.appendChild(mode);
    const seen = state.lastSeen[a.id] || 0;
    if (a.id !== state.selected && a.lastActivity && a.lastActivity > seen) {
      li.appendChild(el("span", "unread"));
    }
    li.onclick = () => selectAgent(a.id);
    ul.appendChild(li);
  }
}

function markSeen(id) {
  state.lastSeen[id] = Date.now();
  localStorage.setItem("porch.lastSeen", JSON.stringify(state.lastSeen));
}

// ---------------------------------------------------------------------------
// transcript rendering
// ---------------------------------------------------------------------------

function agentName() {
  return state.agents.find((a) => a.id === state.selected)?.name || state.selected;
}

function renderLogEntry(e) {
  // Role-less marker (wake / failover / nap / cycle-error / rounds-abort…):
  // an event chip, honest for the human, exactly as in the jsonl.
  if (!e.role && e.kind) {
    const chip = el("div", `event-chip ${e.kind}`);
    let text = e.kind;
    if (e.kind === "failover") text = `failover ${e.from} → ${e.to}`;
    else if (e.kind === "wake") text = `wake${e.sleptMs ? ` after ${Math.round(e.sleptMs / 60000)}m asleep` : ""}`;
    else if (e.kind === "nap") text = `nap — released ${e.dropped ?? "?"} exchange(s)`;
    else if (e.kind === "cycle-error") text = `cycle error: ${String(e.error || "").slice(0, 120)}`;
    else if (e.kind === "rounds-abort") text = `rounds stopped early (${e.completed}/${e.target})`;
    chip.textContent = text;
    chip.title = JSON.stringify(e, null, 2);
    return [chip];
  }

  if (e.role === "tool") {
    const d = el("details", "tool");
    d.appendChild(el("summary", null, `⚙ ${e.tool_name || "tool"} result`));
    const pre = el("pre", null, typeof e.content === "string" ? e.content : JSON.stringify(e.content, null, 2));
    d.appendChild(pre);
    return [d];
  }

  if (e.role === "user" || e.role === "assistant") {
    const nodes = [];
    const msg = el("div", `msg ${e.role}`);
    const who = el("span", "who");
    who.textContent = e.role === "user" ? (e.authoredBy || "you") : agentName() + (e.authoredBy ? ` · ${e.authoredBy}` : "");
    const t = el("span", "timestamp", fmtTime(e.timestamp));
    who.appendChild(t);
    msg.appendChild(who);
    msg.appendChild(document.createTextNode(contentToText(e.content)));
    nodes.push(msg);
    // Tool calls the assistant made, collapsed below the reply.
    for (const tc of e.tool_calls || []) {
      const d = el("details", "tool");
      const name = tc.function?.name || tc.name || "tool";
      d.appendChild(el("summary", null, `⚙ ${name} …`));
      const args = tc.function?.arguments ?? tc.arguments ?? "";
      d.appendChild(el("pre", null, typeof args === "string" ? args : JSON.stringify(args, null, 2)));
      nodes.push(d);
    }
    return nodes;
  }

  return [];
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  }
  return content == null ? "" : JSON.stringify(content, null, 2);
}

function renderReasoning(r, open = true) {
  const d = el("details", "thinking");
  if (open) d.open = true;
  d.appendChild(el("summary", null, `[thinking] ${r.coords || ""} ${fmtTime(r.timestamp)}`.trim()));
  d.appendChild(el("div", "cot", r.text));
  return d;
}

function appendNodes(nodes) {
  const box = $("transcript");
  const pinned = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  for (const n of nodes) box.appendChild(n);
  if (pinned) box.scrollTop = box.scrollHeight;
}

function renderTranscript({ entries, reasoning }) {
  const box = $("transcript");
  box.textContent = "";
  // One chronological stream: CoT blocks land at their own timestamps, which
  // precede the reply they belong to — ambient, above each reply, as in the
  // TUI. Historical CoT starts collapsed; live CoT arrives open.
  const merged = [
    ...entries.map((e) => ({ ts: e.timestamp || "", kind: "log", e })),
    ...reasoning.map((r) => ({ ts: r.timestamp || "", kind: "cot", r })),
  ].sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  const nodes = [];
  for (const item of merged) {
    if (item.kind === "cot") nodes.push(renderReasoning(item.r, false));
    else nodes.push(...renderLogEntry(item.e));
  }
  for (const n of nodes) box.appendChild(n);
  box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------------------
// selection + live stream
// ---------------------------------------------------------------------------

async function selectAgent(id) {
  state.selected = id;
  state.filePath = null;
  markSeen(id);
  renderSidebar();
  $("empty-state").hidden = true;
  $("agent-view").hidden = false;
  $("agent-name").textContent = agentName();
  $("file-editor").hidden = true;
  showTab("conversation");

  if (state.es) {
    state.es.close();
    state.es = null;
  }

  try {
    const data = await api(`/api/agents/${encodeURIComponent(id)}/transcript?days=2`);
    renderTranscript(data);
  } catch (err) {
    toast(`transcript: ${err.message}`, true);
  }

  const es = new EventSource(`/api/agents/${encodeURIComponent(id)}/stream`);
  state.es = es;
  es.addEventListener("log", (ev) => {
    if (state.selected !== id) return;
    appendNodes(renderLogEntry(JSON.parse(ev.data)));
    markSeen(id);
  });
  es.addEventListener("reasoning", (ev) => {
    if (state.selected !== id) return;
    appendNodes([renderReasoning(JSON.parse(ev.data), true)]);
  });
  es.addEventListener("status", (ev) => {
    if (state.selected !== id) return;
    applyStatus(JSON.parse(ev.data));
    refreshAgents();
  });
}

function applyStatus(status) {
  state.status = status;
  const [, , modeText] = lampFor(status);
  let sub = modeText;
  if (status?.state === "awake" && status.wokeAt) sub += ` · up since ${fmtTime(status.wokeAt)}`;
  const a = state.agents.find((x) => x.id === state.selected);
  if (a?.model?.modelId) sub += ` · ${a.model.modelId}`;
  $("agent-substatus").textContent = sub;

  const awake = status?.state === "awake";
  $("btn-visit").disabled = awake || status?.state === "config-error";
  $("btn-resume").disabled = !awake;
  $("btn-resume-n").disabled = !awake;
  $("btn-quit").disabled = !awake;
}

// ---------------------------------------------------------------------------
// actions (two-step confirm — no browser dialogs)
// ---------------------------------------------------------------------------

function twoStep(btn, label, fn) {
  btn.addEventListener("click", async () => {
    if (!btn.classList.contains("confirming")) {
      btn.classList.add("confirming");
      btn.dataset.label = btn.textContent;
      btn.textContent = `${label}?`;
      btn._timer = setTimeout(() => resetConfirm(btn), 3500);
      return;
    }
    resetConfirm(btn);
    await fn();
  });
}

function resetConfirm(btn) {
  clearTimeout(btn._timer);
  btn.classList.remove("confirming");
  if (btn.dataset.label) btn.textContent = btn.dataset.label;
}

async function doControl(action, n) {
  try {
    const body = { action, from: $("sender").value };
    if (n) body.n = n;
    const r = await api(`/api/agents/${encodeURIComponent(state.selected)}/control`, { method: "POST", body });
    toast(`${r.sentinel} queued — takes effect at their next boundary`);
  } catch (err) {
    toast(err.message, true);
  }
}

twoStep($("btn-visit"), "wake them", async () => {
  try {
    const r = await api(`/api/agents/${encodeURIComponent(state.selected)}/visit`, { method: "POST", body: {} });
    toast(r.note || "waking");
  } catch (err) {
    toast(err.message, true);
  }
});

$("btn-resume").addEventListener("click", () => doControl("resume"));
$("btn-resume-n").addEventListener("click", () => {
  const n = parseInt($("resume-n").value, 10);
  if (!Number.isInteger(n) || n <= 0) return toast("N must be a positive integer", true);
  doControl("resume", n);
});
twoStep($("btn-quit"), "really quit", () => doControl("quit"));

// ---------------------------------------------------------------------------
// composer
// ---------------------------------------------------------------------------

async function sendMessage() {
  const text = $("message").value.trim();
  if (!text || !state.selected) return;
  try {
    const r = await api(`/api/agents/${encodeURIComponent(state.selected)}/send`, {
      method: "POST",
      body: { body: text, from: $("sender").value },
    });
    $("message").value = "";
    const chip = el("div", "event-chip", `✉ queued as ${r.from} — delivered at their next boundary`);
    appendNodes([chip]);
  } catch (err) {
    toast(err.message, true);
  }
}

$("btn-send").addEventListener("click", sendMessage);
$("message").addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && !ev.shiftKey) {
    ev.preventDefault();
    sendMessage();
  }
});

// ---------------------------------------------------------------------------
// tabs + home files
// ---------------------------------------------------------------------------

function showTab(name) {
  for (const t of document.querySelectorAll(".tab")) {
    t.classList.toggle("active", t.dataset.tab === name);
  }
  $("tab-conversation").hidden = name !== "conversation";
  $("tab-files").hidden = name !== "files";
  if (name === "files") loadFiles();
}

for (const t of document.querySelectorAll(".tab")) {
  t.addEventListener("click", () => showTab(t.dataset.tab));
}

async function loadFiles() {
  if (!state.selected) return;
  try {
    const { groups } = await api(`/api/agents/${encodeURIComponent(state.selected)}/files`);
    const box = $("files-list");
    box.textContent = "";
    for (const g of groups) {
      box.appendChild(el("h3", null, g.name + (g.readonly ? " (read-only)" : "")));
      for (const f of g.files) {
        const item = el("div", "file", f);
        if (f === state.filePath) item.classList.add("selected");
        item.onclick = () => openFile(f);
        box.appendChild(item);
      }
    }
  } catch (err) {
    toast(err.message, true);
  }
}

async function openFile(rel) {
  try {
    const data = await api(
      `/api/agents/${encodeURIComponent(state.selected)}/file?path=${encodeURIComponent(rel)}`,
    );
    state.filePath = rel;
    state.fileReadonly = !!data.readonly;
    $("file-editor").hidden = false;
    $("file-path").textContent = rel;
    $("file-content").value = data.content;
    $("file-content").readOnly = state.fileReadonly;
    $("btn-save-file").disabled = state.fileReadonly;
    $("file-note").textContent = state.fileReadonly
      ? "read-only in v1 — edit by hand; a web typo must never brick a wake"
      : "hot-reload: a save applies on their next turn";
    loadFiles();
  } catch (err) {
    toast(err.message, true);
  }
}

$("btn-save-file").addEventListener("click", async () => {
  if (!state.filePath || state.fileReadonly) return;
  try {
    const r = await api(`/api/agents/${encodeURIComponent(state.selected)}/file`, {
      method: "PUT",
      body: { path: state.filePath, content: $("file-content").value },
    });
    toast(r.note || "saved");
  } catch (err) {
    toast(err.message, true);
  }
});

// ---------------------------------------------------------------------------
// boot
// ---------------------------------------------------------------------------

refreshAgents();
setInterval(refreshAgents, 5000);
