const SMOOTH = { response: 0.36, damping: 1 };
const MOMENTUM = { response: 0.34, damping: 0.82 };
const reduceQuery = matchMedia("(prefers-reduced-motion: reduce)");
const themeQuery = matchMedia("(prefers-color-scheme: dark)");
let reduce = reduceQuery.matches;
reduceQuery.addEventListener("change", (event) => { reduce = event.matches; applyChrome(); });
themeQuery.addEventListener("change", () => applyChrome());

const accents = ["#0078D4", "#00B7C3", "#00CC6A", "#107C10", "#8764B8", "#C239B3", "#E74856", "#FF8C00", "#FFB900"];
const profiles = ["code", "browser", "operations", "research", "cowork", "chat"];
const zones = ["UTC", "America/Los_Angeles", "America/New_York", "Europe/London", "Asia/Kolkata", "Asia/Singapore"];
const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const widths = ["narrow", "wide", "large"];
const sizes = [12, 13, 14, 15, 16, 18];
const modeHelp = {
  full_control: "Full control runs actions without individual approvals. Recovery and maintenance holds still apply.",
  auto: "Auto runs trusted routine work and asks before financial, destructive, security-sensitive, or unknown actions.",
};
const setupSteps = [
  ["Prepare the server", "Read-only preflight. No install has started."],
  ["Install the runtime", "Sample stage. Packages are not downloaded."],
  ["Start Outpost", "Sample stage. No service is started."],
  ["Connect this Mac", "Sample stage. This Mac is not enrolled."],
];
const apps = {
  tasks: { title: "tasks", color: "#0078D4" },
  machines: { title: "machines", color: "#5C2D91" },
  library: { title: "library", color: "#CA5010" },
  automations: { title: "automations", color: "#C239B3" },
  memory: { title: "memory", color: "#107C10" },
  review: { title: "review", color: "#D13438" },
  settings: { title: "settings", color: null },
};

const KEY = "outpost.metro.live.v2";
function seed() {
  return {
    version: 2, seq: 40, accent: "#0078D4", theme: "dark", fontSize: 15, width: "narrow",
    startup: "home", detail: "compact", frosted: true, font: "segoe", defaultModel: "qwen3",
    setupStage: 0, recoveryHold: false, serverId: "s1",
    servers: [
      { id: "s1", label: "Outpost 1", connected: true, sequence: 8, worker: "idle", endpoint: "http://127.0.0.1:4318" },
      { id: "s2", label: "Outpost 2", connected: false, sequence: 7, worker: "idle", endpoint: "No route" },
    ],
    models: ["qwen3", "gpt-oss", "deepseek-r1"],
    providers: [{ id: "ollama", name: "Ollama", connected: true }, { id: "openai", name: "OpenAI", connected: false }],
    devices: [{ id: "mac", name: "This Mac", paired: true, here: true }],
    tasks: [
      {
        id: "t1", serverId: "s1", title: "Review the signed release", profile: "code", mode: "auto", model: "qwen3", state: "waiting",
        messages: [
          { role: "you", text: "Review the signed release before anything is authorized.", detail: "Profile code · Auto" },
          { role: "outpost", text: "A host read is waiting. Approve only the arguments on the review.", detail: "Action read-directory · pending" },
        ],
        attachments: [],
        files: [{ name: "release-notes.md", path: "library/release-notes.md" }, { name: "install-record.md", path: "library/install-record.md" }],
        changes: [{ file: "desktop/src/App.tsx", summary: "No edit in this mock. The file is listed so the workspace has something to open." }],
        pages: [{ url: "https://example.invalid/release", title: "Release sequence 8", extract: "Coordinator features can update while the runtime pin stays put." }],
        subagents: [{ id: "g1", title: "Read the release notes", state: "finished", activity: ["Opened release-notes.md", "Compared sequence 8 with this app"], result: "Sequence 8 matches the sample release. No server was contacted." }],
      },
      {
        id: "t2", serverId: "s1", title: "Drain idle work on Outpost 1", profile: "operations", mode: "full_control", model: "qwen3", state: "queued",
        messages: [{ role: "you", text: "Drain idle work on Outpost 1.", detail: "Queued behind the review." }],
        attachments: [], files: [], changes: [], pages: [], subagents: [],
      },
      {
        id: "t3", serverId: "s2", title: "Summarize yesterday’s library notes", profile: "research", mode: "auto", model: "deepseek-r1", state: "paused",
        messages: [{ role: "you", text: "Summarize yesterday’s library notes.", detail: "Paused. Outpost 2 is idle." }],
        attachments: [], files: [], changes: [], pages: [], subagents: [],
      },
    ],
    reviews: [{
      id: "r1", taskId: "t1", title: "Read a directory on the server", tool: "host.read",
      args: { path: "/var/lib/outpost", server: "Outpost 1" }, nonce: "sample-nonce", digest: "sample-digest", state: "pending",
    }],
    artifacts: [
      { id: "a1", serverId: "s1", taskId: "t1", name: "Install record", format: "Markdown", size: "12 KB", kind: "text", body: "Outpost 1 native install. Sample document. Existing Kubernetes data is not migrated or removed." },
      { id: "a2", serverId: "s1", taskId: "t1", name: "Release sequence 8", format: "Markdown", size: "4 KB", kind: "text", body: "Coordinator features can update while Pi’s version stays put. This page is sample text." },
      { id: "a3", serverId: "s1", taskId: "t1", name: "Browser session", format: "Screenshot", size: "1 page", kind: "image", body: "14 pages were saved from a sample session." },
    ],
    memories: [
      { id: "m1", scope: "shared", serverId: null, project: "", title: "Full control is the default setup choice", body: "Restricted workspace mode stays optional.", updated: Date.now() - 86400000 },
      { id: "m2", scope: "server", serverId: "s1", project: "outpost", title: "Do not migrate Kubernetes data", body: "Existing clusters stay as they are.", updated: Date.now() - 3600000 },
    ],
    automations: [
      { id: "u1", serverId: "s1", name: "Nightly library digest", goal: "Summarize new library notes.", profile: "research", mode: "auto", frequency: "interval", interval: 1440, preset: "daily", time: "09:00", days: [1, 2, 3, 4, 5], expression: "0 9 * * 1-5", zone: "UTC", missed: "skip", paused: true },
      { id: "u2", serverId: "s1", name: "Weekday update check", goal: "Check whether the server matches this app.", profile: "operations", mode: "auto", frequency: "calendar", interval: 60, preset: "weekdays", time: "09:00", days: [1, 2, 3, 4, 5], expression: "0 9 * * 1-5", zone: "Asia/Kolkata", missed: "skip", paused: true },
    ],
    terminals: {
      s1: ["outpost 1   loopback", "coordinator listening", "worker      idle", "release     sequence 8"],
      s2: ["outpost 2   no route"],
    },
  };
}

function load() {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) || "null");
    if (value && value.version === 2 && Array.isArray(value.tasks)) return value;
  } catch { /* sample seed */ }
  return seed();
}
let state = load();
const draft = { profile: "code", mode: "full_control", model: state.defaultModel, scope: "shared" };
let route = { app: null, pivot: 0, taskId: null, docId: null, serverId: "s1", overlay: null };
let overlayHide = false;

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* private mode */ }
  try { sessionStorage.setItem("outpost.metro.route", JSON.stringify({ app: route.app, pivot: route.pivot, taskId: route.taskId, docId: route.docId, serverId: route.serverId })); } catch { /* ignore */ }
}
function nid(prefix) { state.seq += 1; return `${prefix}${state.seq}`; }
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}
function taskById(id) { return state.tasks.find((item) => item.id === id); }
function serverById(id) { return state.servers.find((item) => item.id === id); }
function pendingReviews(taskId) {
  return state.reviews.filter((item) => item.state === "pending" && (!taskId || item.taskId === taskId));
}
function cap(value) { return value ? value[0].toUpperCase() + value.slice(1).replaceAll("_", " ") : ""; }

class Spring {
  constructor(value, opts) { this.x = value; this.v = 0; this.target = value; this.response = opts.response; this.damping = opts.damping; }
  tune(opts) { this.response = opts.response; this.damping = opts.damping; }
  set(target, velocity) {
    this.target = target;
    if (reduce && !this.tracking) { this.snap(target); wake(); return; }
    if (velocity != null) this.v = velocity;
    wake();
  }
  snap(value) { this.x = this.target = value; this.v = 0; }
  get settled() { return Math.abs(this.x - this.target) < 0.2 && Math.abs(this.v) < 0.2; }
  step(dt) {
    if (this.tracking || this.settled) {
      if (!this.tracking && (this.x !== this.target || this.v !== 0)) { this.x = this.target; this.v = 0; }
      return;
    }
    const k = (2 * Math.PI / this.response) ** 2;
    const c = (4 * Math.PI * this.damping) / this.response;
    const steps = Math.max(1, Math.ceil(dt / 0.008));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      const a = -k * (this.x - this.target) - c * this.v;
      this.v += a * h;
      this.x += this.v * h;
    }
  }
}
const springs = [];
function spring(value, opts) { const next = new Spring(value, opts); springs.push(next); return next; }
let raf = 0; let last = 0;
function wake() { if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); } }
function frame(now) {
  const dt = Math.min(0.032, (now - last) / 1000 || 0.016);
  last = now;
  for (const item of springs) item.step(dt);
  renderMotion();
  if (springs.some((item) => !item.settled && !item.tracking)) raf = requestAnimationFrame(frame);
  else raf = 0;
}
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
function project(velocity, deceleration = 0.998) { return (velocity / 1000) * deceleration / (1 - deceleration); }
function rubberband(overshoot, dimension, constant = 0.55) {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}
function velocityOf(history) {
  const lastPoint = history[history.length - 1];
  let earlier = history[0];
  for (let i = history.length - 1; i >= 0; i--) { earlier = history[i]; if (lastPoint.t - history[i].t > 70) break; }
  const dt = (lastPoint.t - earlier.t) / 1000;
  return dt > 0 ? (lastPoint.x - earlier.x) / dt : 0;
}

const launch = spring(0, SMOOTH);
const toastOpacity = spring(0, SMOOTH);
const toastY = spring(12, SMOOTH);
const overlayO = spring(0, SMOOTH);
const overlayY = spring(32, SMOOTH);
let origin = null; let sourceEl = null; let hideTimer = 0; let toastTimer = 0; let checking = false;
const meter = spring(0, { response: 0.55, damping: 1 });
const pivots = [];
const knobs = [];
let liveTimer = 0;
let liveIndex = 0;

const shell = document.getElementById("shell");
const shellScale = document.getElementById("shell-scale");
const sheet = document.getElementById("sheet");
const back = document.getElementById("back");
const toastEl = document.getElementById("toast");
const overlay = document.getElementById("overlay");
const overlayCard = document.getElementById("overlay-card");
const scrim = document.getElementById("scrim");
const track = document.getElementById("track");
const sky = document.getElementById("sky");
const pano = document.getElementById("pano");

function toast(message) {
  toastEl.textContent = message;
  toastOpacity.set(1);
  toastY.tune(SMOOTH);
  toastY.set(0);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastOpacity.set(0); toastY.set(10); }, 2600);
}
function colorFor(id) { return id === "settings" ? state.accent : id === "review" && !pendingReviews().length ? "#4A5459" : apps[id].color; }
function resolvedTheme() {
  if (state.theme === "auto") return themeQuery.matches ? "dark" : "light";
  return state.theme;
}
function applyChrome() {
  document.documentElement.dataset.theme = resolvedTheme();
  document.documentElement.dataset.glass = state.frosted ? "true" : "false";
  document.documentElement.dataset.width = state.width;
  document.documentElement.dataset.detail = state.detail;
  document.documentElement.dataset.font = state.font;
  document.documentElement.style.setProperty("--accent", state.accent);
  document.documentElement.style.setProperty("--type-scale", String(state.fontSize / 15));
  if (route.app === "settings") shellScale.style.background = state.accent;
}

function head(title) { return `<header class="app-head"><p class="eyebrow">outpost · sample</p><h1>${esc(title)}</h1></header>`; }
function pivot(names, pages) {
  const tabs = names.map((name, index) => `<button class="pivot-tab" type="button" role="tab" aria-selected="${index === 0}">${esc(name)}</button>`).join("");
  const body = pages.map((page) => `<section class="pivot-page">${page}</section>`).join("");
  return `<div class="pivot"><div class="pivot-tabs" role="tablist">${tabs}<span class="pivot-bar"></span></div><div class="pivot-viewport"><div class="pivot-track">${body}</div></div></div>`;
}
function row(kicker, title, body, actions = "") {
  return `<article class="row"><div class="split"><div><span class="kicker">${esc(kicker)}</span><h3>${esc(title)}</h3><p>${esc(body)}</p></div>${actions}</div></article>`;
}
function chips(group, values, current, labeler = cap) {
  return `<div class="chips" role="group" aria-label="${esc(group)}">${values.map((value) => `<button class="chip" type="button" data-act="pick" data-group="${esc(group)}" data-value="${esc(value)}" aria-pressed="${value === current}">${esc(labeler(value))}</button>`).join("")}</div>`;
}

function taskList(items, empty) {
  if (!items.length) return `<p>${esc(empty)}</p>`;
  return items.map((item) => `<button class="row" type="button" data-act="open-task" data-id="${item.id}" style="width:min(100%,var(--measure));background:transparent;text-align:left"><span class="kicker">${esc(item.state)} · ${esc(item.profile)} · ${esc(serverById(item.serverId)?.label || "")}</span><h3>${esc(item.title)}</h3><p>${esc(modeHelp[item.mode])}</p></button>`).join("");
}

function conversation(task) {
  const waiting = pendingReviews(task.id)[0];
  const closed = task.state === "stopped";
  const banner = waiting ? `<button class="primary" type="button" data-act="open-review" data-id="${waiting.id}">Review the exact action</button>` : "";
  const messages = task.messages.map((message) => `<article class="bubble"><span class="who">${esc(message.role)}</span><p>${esc(message.text)}</p>${message.detail ? `<p class="detail">${esc(message.detail)}</p>` : ""}</article>`).join("");
  const files = task.attachments.length ? `<p class="detail">${esc(task.attachments.join(", "))}</p>` : "";
  return `<div class="measure">${banner}${messages}${files}</div><form class="measure" data-form="follow" data-id="${task.id}"><label class="field-label" for="follow">Next step</label><textarea id="follow" class="goal" name="text" ${closed ? "disabled" : ""} placeholder="${closed ? "This task is closed. Start a new task to continue." : "Ask a follow-up, or give Outpost the next step"}"></textarea><div class="inline-actions" style="margin-top:12px"><button class="primary" type="submit" ${closed ? "disabled" : ""}>Send</button><button class="ghost" type="button" data-act="attach" ${closed ? "disabled" : ""}>Attach</button><input id="attach" name="file" type="file" hidden><button class="ghost" type="button" data-act="pause" data-id="${task.id}" ${closed ? "disabled" : ""}>${task.state === "paused" ? "Resume" : "Pause"}</button><button class="ghost" type="button" data-act="stop" data-id="${task.id}" ${closed ? "disabled" : ""}>Stop</button></div></form>`;
}
function workspace(task) {
  const files = task.files.length ? task.files.map((file) => row("File", file.name, file.path)).join("") : "<p>No files yet.</p>";
  const changes = task.changes.length ? task.changes.map((change) => row("Change", change.file, change.summary)).join("") : "<p>No edits in this mock.</p>";
  const pages = task.pages.length ? task.pages.map((page) => row("Browser", page.title, `${page.url} — ${page.extract}`)).join("") : "<p>No browser pages.</p>";
  const agents = task.subagents.length ? task.subagents.map((run) => `<button class="row" type="button" data-act="subagent" data-id="${run.id}" style="width:min(100%,var(--measure));background:transparent;text-align:left"><span class="kicker">${esc(run.state)}</span><h3>${esc(run.title)}</h3><p>${esc(run.result || run.activity[0] || "No activity yet.")}</p></button>`).join("") : "<p>No subagents.</p>";
  return `<section class="measure"><h2 class="kicker">Files</h2>${files}<h2 class="kicker">Changes</h2>${changes}<h2 class="kicker">Browser</h2>${pages}<h2 class="kicker">Subagents</h2>${agents}</section>`;
}
function terminalBlock(serverId, formId) {
  const lines = (state.terminals[serverId] || []).join("\n");
  return `<pre class="term">${esc(lines) || " "}</pre><form class="compose-row" data-form="terminal" data-id="${esc(serverId)}" id="${formId}"><input class="line-input" name="command" aria-label="Terminal command" placeholder="help" autocomplete="off"><button class="primary" type="submit">Run</button></form>`;
}

function tasksView() {
  const task = taskById(route.taskId);
  if (task) {
    const server = serverById(task.serverId);
    return `${head(task.title)}<p class="kicker">${esc(task.state)} · ${esc(task.profile)} · ${esc(task.mode.replaceAll("_", " "))} · ${esc(server?.label || "")} · ${esc(task.model)}</p>${chips("mode", ["full_control", "auto"], task.mode, (value) => value === "full_control" ? "Full control" : "Auto")}<p class="help">${esc(modeHelp[task.mode])}</p>${pivot(["conversation", "workspace", "terminal"], [conversation(task), workspace(task), terminalBlock(task.serverId, "task-term")])}`;
  }
  const now = state.tasks.filter((item) => item.state === "running" || item.state === "waiting");
  const queue = state.tasks.filter((item) => item.state === "queued" || item.state === "paused");
  const composer = `<form data-form="create"><label class="field-label" for="goal">What should Outpost do</label><textarea id="goal" class="goal" name="goal" placeholder="Describe a change, a problem, or something to build"></textarea>${chips("profile", profiles, draft.profile)}${chips("mode", ["full_control", "auto"], draft.mode, (value) => value === "full_control" ? "Full control" : "Auto")}<p class="help">${esc(modeHelp[draft.mode])}</p><label class="field-label" for="model">Model</label><select class="line" id="model" name="model">${state.models.map((model) => `<option ${model === draft.model ? "selected" : ""}>${esc(model)}</option>`).join("")}</select><div class="inline-actions" style="margin-top:16px"><button class="primary" type="submit">Start task</button></div></form>`;
  return `${head("tasks")}${pivot(["now", "queue", "history"], [composer + taskList(now, "Nothing is running."), taskList(queue, "The queue is clear."), `<label class="field-label" for="history-filter">Find a task</label><input class="line-input" id="history-filter" data-act="filter-history" placeholder="Title, profile, or server">${divHistory()}`])}`;
}
function divHistory() { return `<div id="history-list">${taskList(state.tasks, "No tasks yet.")}</div>`; }

function machinesView() {
  const servers = state.servers.map((server) => row(server.connected ? "Connected" : "Idle", server.label, `${server.endpoint} · sequence ${server.sequence} · worker ${server.worker}`, `<button class="ghost" type="button" data-act="terminal" data-id="${server.id}">Terminal</button><button class="ghost" type="button" data-act="reconnect" data-id="${server.id}">${server.connected ? "Refresh" : "Reconnect"}</button>`)).join("");
  const stage = state.setupStage;
  const setup = stage >= setupSteps.length
    ? `<p>The sample plan is complete. Nothing was installed.</p><button class="ghost" type="button" data-act="reset-setup">Review again</button>`
    : `<article class="row"><span class="kicker">Stage ${stage + 1} of ${setupSteps.length}</span><h3>${esc(setupSteps[stage][0])}</h3><p>${esc(setupSteps[stage][1])}</p><div class="inline-actions"><button class="primary" type="button" data-act="setup-next">${stage === 0 ? "Review the plan" : "Continue"}</button></div></article><pre class="term">${esc(state.terminals.setup || "")}</pre>`;
  const updates = state.servers.map((server) => row(server.connected ? "This app" : "Offline", server.label, server.connected ? `Sequence ${server.sequence}. A check here does not contact a server.` : "Reconnect before checking updates.")).join("") + `<div class="meter" id="meter" hidden><span id="meter-bar"></span></div><button class="primary" type="button" id="check-updates" data-act="check">Check for updates</button>`;
  return `${head("machines")}${pivot(["servers", "terminal", "setup", "updates"], [servers, `<div class="chips">${state.servers.map((server) => `<button class="chip" type="button" data-act="terminal" data-id="${server.id}" aria-pressed="${(route.serverId || "s1") === server.id}">${esc(server.label)}</button>`).join("")}</div>${terminalBlock(route.serverId || "s1", "machine-term")}`, setup, updates])}`;
}
function libraryView() {
  const doc = state.artifacts.find((item) => item.id === route.docId);
  if (doc) {
    const task = taskById(doc.taskId);
    const picture = doc.kind === "image" ? `<div class="frame"><strong>${esc(doc.name)}</strong></div>` : `<p class="help" style="font-size:1.2rem;font-weight:300">${esc(doc.body)}</p>`;
    return `${head(doc.name)}<p class="kicker">${esc(serverById(doc.serverId)?.label || "")} · ${esc(doc.format)} · ${esc(doc.size)}</p>${picture}<div class="inline-actions">${task ? `<button class="primary" type="button" data-act="open-task" data-id="${task.id}">Open chat</button>` : ""}</div>`;
  }
  const files = state.artifacts.map((item) => `<button class="row" type="button" data-act="open-doc" data-id="${item.id}" style="width:min(100%,var(--measure));background:transparent;text-align:left"><span class="kicker">${esc(serverById(item.serverId)?.label || "")} · ${esc(item.format)} · ${esc(item.size)}</span><h3>${esc(item.name)}</h3><p>${esc(item.body)}</p></button>`).join("");
  const offline = state.servers.filter((server) => !server.connected).map((server) => server.label);
  const note = offline.length ? `<p>Offline: ${esc(offline.join(", "))}. Previously loaded records stay readable.</p>` : "";
  return `${head("library")}<p class="help">Files, screenshots, and results from your servers.</p>${note}${files || "<p>No outputs yet.</p>"}`;
}
function scheduleLine(item) {
  const when = item.frequency === "once" ? "Once" : item.frequency === "interval" ? `Every ${item.interval} min` : `${cap(item.preset)} · ${item.time} · ${item.zone}`;
  return row(item.paused ? "Paused" : "Running", item.name, `${when}. ${item.goal}`, `<button class="switch" type="button" data-act="toggle-auto" data-id="${item.id}" aria-pressed="${!item.paused}" aria-label="${item.paused ? "Resume" : "Pause"} ${esc(item.name)}"><span class="switch-knob"></span></button>`);
}
function automationsView() {
  const list = state.automations.map((item) => `<div data-auto="${item.id}">${scheduleLine(item)}<div class="inline-actions"><button class="ghost" type="button" data-act="edit-auto" data-id="${item.id}">Edit</button><button class="ghost" type="button" data-act="delete-auto" data-id="${item.id}">Delete</button></div></div>`).join("");
  return `${head("automations")}<button class="primary" type="button" data-act="edit-auto">New schedule</button><div id="auto-list">${list || "<p>No schedules.</p>"}</div>`;
}
function memoryView() {
  const shared = state.memories.filter((item) => item.scope === "shared");
  const local = state.memories.filter((item) => item.scope === "server");
  const paint = (items) => items.map((item) => row(item.scope === "server" ? `${serverById(item.serverId)?.label || "Server"}${item.project ? " · " + item.project : ""}` : "Shared", item.title, item.body, `<button class="ghost" type="button" data-act="edit-memory" data-id="${item.id}">Edit</button><button class="ghost" type="button" data-act="delete-memory" data-id="${item.id}">Delete</button>`)).join("") || "<p>No notes.</p>";
  return `${head("memory")}<p class="help">Keep notes for every server or just one.</p><button class="primary" type="button" data-act="edit-memory">New note</button>${pivot(["shared", "this server"], [paint(shared), paint(local)])}`;
}
function settingsView() {
  const personal = `<span class="field-label">Accent</span><div class="swatches">${accents.map((color) => `<button class="swatch" type="button" data-act="accent" data-value="${color}" aria-label="Accent ${color}" aria-pressed="${color.toLowerCase() === state.accent.toLowerCase()}" style="background:${color};color:${isLight(color) ? "#1a1a1a" : "#fff"}">${color.toLowerCase() === state.accent.toLowerCase() ? "✓" : ""}</button>`).join("")}</div><p>The accent colors Start and this page.</p><h2 class="kicker">Theme</h2>${chips("theme", ["auto", "dark", "light"], state.theme)}<p class="help">Auto follows this Mac.</p>`;
  const general = `<h2 class="kicker">On startup</h2>${chips("startup", ["home", "last"], state.startup, (value) => value === "home" ? "New task" : "Last page")}<h2 class="kicker">Font</h2>${chips("font", ["segoe", "selawik"], state.font, (value) => value === "segoe" ? "Segoe" : "Selawik")}<h2 class="kicker">Font size</h2><div class="chips">${sizes.map((size) => `<button class="chip" type="button" data-act="font-size" data-value="${size}" aria-pressed="${state.fontSize === size}">${size}</button>`).join("")}</div><h2 class="kicker">Conversation width</h2>${chips("width", widths, state.width)}<h2 class="kicker">Conversation detail</h2>${chips("detail", ["compact", "extended"], state.detail)}<h2 class="kicker">Rail</h2><button class="chip" type="button" data-act="frost" aria-pressed="${state.frosted}">${state.frosted ? "Frosted" : "Solid"}</button><p class="help"><button class="ghost" type="button" data-act="reset-mock">Reset this mock</button></p>`;
  const connection = state.servers.map((server) => row(server.connected ? "Connected" : "Offline", server.label, server.endpoint, `<button class="ghost" type="button" data-act="reconnect" data-id="${server.id}">${server.connected ? "Refresh" : "Reconnect"}</button>`)).join("") + `<p class="help">Server updates live on Machines.</p><button class="ghost" type="button" data-act="goto" data-app="machines" data-pivot="3">Open updates</button>`;
  const models = `<h2 class="kicker">Default model</h2>${chips("model", state.models, state.defaultModel, (value) => value)}<h2 class="kicker">Providers</h2>${state.providers.map((provider) => row(provider.connected ? "Connected" : "Signed out", provider.name, provider.connected ? "Available to new tasks in this mock." : "Sign-in here does not contact an account.", `<button class="ghost" type="button" data-act="provider" data-id="${provider.id}">${provider.connected ? "Sign out" : "Sign in"}</button>`)).join("")}`;
  const devices = state.devices.map((device) => row(device.here ? "This Mac" : "Paired", device.name, device.paired ? "Paired in this mock." : "Not paired.")).join("") + `<button class="primary" type="button" data-act="pair">Pair a device</button>`;
  const recovery = `<p>${state.recoveryHold ? "A sample hold is on. Maintenance waits." : "No hold. Sample only."}</p><button class="chip" type="button" data-act="hold" aria-pressed="${state.recoveryHold}">${state.recoveryHold ? "Clear hold" : "Place a hold"}</button>${[
    ["Confirm the server", "hostname && uname -a"],
    ["Discover Outpost services", "systemctl list-units 'outpost*'"],
    ["Leave Kubernetes in place", "kubectl config current-context"],
  ].map(([title, command]) => row("Recovery", title, command, `<button class="ghost" type="button" data-act="copy" data-value="${esc(command)}">Copy</button>`)).join("")}`;
  return `${head("settings")}${pivot(["personalize", "general", "connection", "models", "devices", "recovery"], [personal, general, connection, models, devices, recovery])}`;
}
function reviewView() {
  const items = state.reviews;
  if (!items.length) return `${head("review")}<p>Nothing is waiting for approval.</p>`;
  return `${head("review")}${items.map((item) => `<button class="row" type="button" data-act="open-review" data-id="${item.id}" style="width:min(100%,var(--measure));background:transparent;text-align:left"><span class="kicker">${esc(item.state)} · ${esc(item.tool)}</span><h3>${esc(item.title)}</h3><p>${esc(Object.entries(item.args).map(([key, value]) => `${key} ${value}`).join(" · "))}</p></button>`).join("")}`;
}
const views = { tasks: tasksView, machines: machinesView, library: libraryView, automations: automationsView, memory: memoryView, settings: settingsView, review: reviewView };

function isLight(hex) {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.72;
}

class Pivot {
  constructor(root) {
    this.root = root;
    this.tabs = [...root.querySelectorAll(".pivot-tab")];
    this.pages = [...root.querySelectorAll(".pivot-page")];
    this.track = root.querySelector(".pivot-track");
    this.viewport = root.querySelector(".pivot-viewport");
    this.bar = root.querySelector(".pivot-bar");
    this.index = 0;
    this.offset = spring(0, SMOOTH);
    this.drag = null;
    this.viewport.addEventListener("pointerdown", (event) => this.down(event));
    this.viewport.addEventListener("pointermove", (event) => this.move(event));
    this.viewport.addEventListener("pointerup", (event) => this.up(event));
    this.viewport.addEventListener("pointercancel", (event) => this.up(event));
    this.tabs.forEach((tab, index) => tab.addEventListener("click", () => this.go(index, true)));
    pivots.push(this);
  }
  width() { return this.viewport.clientWidth || 1; }
  down(event) {
    if (event.button !== 0 || event.clientX < 32 || event.target.closest("button, input, textarea, a, select, pre, form")) return;
    this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: this.offset.x, locked: false, history: [{ x: event.clientX, t: performance.now() }] };
  }
  move(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.locked) {
      if (Math.hypot(dx, dy) < 10) return;
      if (Math.abs(dy) > Math.abs(dx)) { this.drag = null; return; }
      drag.locked = true;
      this.offset.tracking = true;
      this.viewport.setPointerCapture(event.pointerId);
    }
    let next = drag.start + dx;
    const min = -(this.pages.length - 1) * this.width();
    if (next > 0) next = rubberband(next, this.width());
    else if (next < min) next = min - rubberband(min - next, this.width());
    this.offset.x = this.offset.target = next;
    this.offset.v = 0;
    drag.history.push({ x: event.clientX, t: performance.now() });
    wake();
  }
  up(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    this.drag = null;
    this.offset.tracking = false;
    if (!drag.locked) return;
    const velocity = velocityOf(drag.history);
    const width = this.width();
    let index = clamp(Math.round(-(this.offset.x + project(velocity)) / width), 0, this.pages.length - 1);
    this.index = index;
    route.pivot = index;
    this.offset.tune(MOMENTUM);
    this.offset.set(-index * width, velocity);
  }
  go(index, tapped) {
    this.index = index;
    route.pivot = index;
    this.offset.tracking = false;
    this.offset.tune(tapped ? SMOOTH : MOMENTUM);
    this.offset.set(-index * this.width(), tapped ? 0 : undefined);
  }
  render() {
    const width = this.width();
    this.track.style.transform = `translate3d(${this.offset.x}px, 0, 0)`;
    const fractional = clamp(-this.offset.x / width, 0, Math.max(0, this.tabs.length - 1));
    const nearest = Math.round(fractional);
    this.tabs.forEach((tab, index) => tab.setAttribute("aria-selected", index === nearest ? "true" : "false"));
    if (this.offset.settled && !this.offset.tracking) {
      this.index = nearest;
      this.pages.forEach((page, index) => { page.inert = index !== nearest; });
    }
    const left = Math.floor(fractional);
    const right = Math.min(this.tabs.length - 1, left + 1);
    const blend = fractional - left;
    const a = this.tabs[left];
    const b = this.tabs[right];
    if (!a || !this.bar) return;
    const x = a.offsetLeft + ((b?.offsetLeft ?? a.offsetLeft) - a.offsetLeft) * blend;
    const w = a.offsetWidth + ((b?.offsetWidth ?? a.offsetWidth) - a.offsetWidth) * blend;
    this.bar.style.transform = `translate3d(${x}px, 0, 0) scaleX(${Math.max(w, 8) / 24})`;
  }
}

class Panorama {
  constructor() {
    this.offset = spring(0, SMOOTH);
    this.drag = null;
    pano.addEventListener("pointerdown", (event) => this.down(event));
    pano.addEventListener("pointermove", (event) => this.move(event));
    pano.addEventListener("pointerup", (event) => this.up(event));
    pano.addEventListener("pointercancel", (event) => this.up(event));
  }
  limit() { return Math.min(0, pano.clientWidth - track.scrollWidth); }
  down(event) {
    if (event.button !== 0 || event.target.closest("button, input, textarea, a")) return;
    this.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, start: this.offset.x, locked: false, history: [{ x: event.clientX, t: performance.now() }] };
  }
  move(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.locked) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dy) > Math.abs(dx)) { this.drag = null; return; }
      drag.locked = true;
      this.offset.tracking = true;
      pano.setPointerCapture(event.pointerId);
    }
    let next = drag.start + dx;
    const min = this.limit();
    if (next > 0) next = rubberband(next, pano.clientWidth);
    else if (next < min) next = min - rubberband(min - next, pano.clientWidth);
    this.offset.x = this.offset.target = next;
    this.offset.v = 0;
    drag.history.push({ x: event.clientX, t: performance.now() });
    wake();
  }
  up(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    this.drag = null;
    this.offset.tracking = false;
    if (!drag.locked) return;
    const velocity = velocityOf(drag.history);
    const target = clamp(this.offset.x + project(velocity), this.limit(), 0);
    this.offset.tune(MOMENTUM);
    this.offset.set(target, velocity);
  }
  render() {
    track.style.transform = `translate3d(${this.offset.x}px, 0, 0)`;
    sky.style.transform = `translate3d(${this.offset.x * 0.28}px, 0, 0)`;
  }
}

function tileButton(spec) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `tile ${spec.size || "medium"}`;
  button.dataset.open = spec.open;
  button.dataset.title = spec.title;
  if (spec.task) button.dataset.task = spec.task;
  if (spec.pivot) button.dataset.pivot = String(spec.pivot);
  if (spec.col) button.style.gridColumn = spec.col;
  if (spec.row) button.style.gridRow = spec.row;
  button.style.setProperty("--tile", spec.color);
  const live = spec.live ? `<span class="live"><span class="live-track"></span></span>` : "";
  const note = spec.note ? `<span class="tile-note">${esc(spec.note)}</span>` : "";
  button.innerHTML = `${live}${note}<span class="tile-name">${esc(spec.title)}</span>`;
  if (spec.live) button.dataset.live = JSON.stringify(spec.live);
  bindPress(button, () => openFrom(spec.open, button, { pivot: spec.pivot || 0, taskId: spec.task || null }));
  return button;
}
function bindPress(button, onTap) {
  let press = null;
  button.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    button.classList.add("is-pressed");
    press = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  });
  button.addEventListener("pointermove", (event) => {
    if (!press || press.id !== event.pointerId) return;
    if (Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) press.moved = true;
  });
  const end = (event) => {
    if (!press || press.id !== event.pointerId) return;
    const tap = event.type === "pointerup" && !press.moved;
    press = null;
    button.classList.remove("is-pressed");
    if (tap) onTap();
  };
  button.addEventListener("pointerup", end);
  button.addEventListener("pointercancel", end);
}

function tileSpecs() {
  const running = state.tasks.filter((item) => item.state === "running" || item.state === "waiting");
  const reviewN = pendingReviews().length;
  const autos = state.automations.filter((item) => !item.paused).length;
  const latest = state.tasks[0];
  return {
    pinned: [
      { open: "tasks", title: "tasks", size: "large", color: apps.tasks.color, col: "1 / span 2", row: "1 / span 2", live: [[`${running.length} running`, latest ? latest.title : "Nothing queued"], [`${state.tasks.length} tasks`, "Queue, history, and a new task"], [`${reviewN} waiting`, reviewN ? "An exact action needs you" : "No review open"]] },
      { open: "tasks", title: "new task", color: apps.tasks.color, note: "Composer", col: "3", row: "1" },
      { open: "library", title: "library", color: apps.library.color, note: `${state.artifacts.length} files`, col: "4", row: "1" },
      { open: "machines", title: "machines", size: "wide", color: apps.machines.color, col: "3 / span 2", row: "2", live: state.servers.map((server) => [server.label, server.connected ? `Connected · sequence ${server.sequence}` : "Idle"]) },
      { open: "automations", title: "automations", color: apps.automations.color, note: autos ? `${autos} running` : `${state.automations.length} schedules`, col: "1", row: "3" },
      { open: "memory", title: "memory", color: apps.memory.color, note: `${state.memories.length} notes`, col: "2", row: "3" },
      { open: "review", title: "review", color: colorFor("review"), note: reviewN ? `${reviewN} waiting` : "Clear", col: "3", row: "3" },
      { open: "machines", title: "updates", color: apps.machines.color, note: "Sequence 8", pivot: 3, col: "4", row: "3" },
    ],
    recent: state.tasks.slice(0, 4).map((item) => ({ open: "tasks", title: item.title, size: "wide", color: apps.tasks.color, note: item.state, task: item.id })),
    servers: state.servers.map((server) => ({ open: "machines", title: server.label, size: "wide", color: server.connected ? apps.machines.color : "#4A5459", note: server.connected ? "Connected" : "Idle" })),
  };
}

function renderStart() {
  const specs = tileSpecs();
  const intro = `<section class="intro"><p class="product">outpost</p><h1>this mac</h1><p class="date" id="date"></p><label class="search"><input id="search" type="search" placeholder="Type here to search" autocomplete="off" aria-label="Search tiles"></label><p class="hint">Visual mock. Nothing here talks to a server. Drag sideways. Esc comes back.</p></section>`;
  const group = (name) => `<section class="group" data-group="${name}"><h2>${name}</h2><div class="tiles"></div></section>`;
  track.innerHTML = intro + group("pinned") + group("recent") + group("servers");
  const date = document.getElementById("date");
  if (date) date.textContent = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric" }).format(new Date());
  const mount = (name, items) => {
    const root = track.querySelector(`[data-group="${name}"] .tiles`);
    items.forEach((spec) => root.appendChild(tileButton(spec)));
  };
  mount("pinned", specs.pinned);
  mount("recent", specs.recent);
  mount("servers", specs.servers);
  document.getElementById("search").addEventListener("input", filterTiles);
  paintLive();
  clearInterval(liveTimer);
  liveTimer = setInterval(paintLive, 4200);
  document.querySelectorAll(".rail-btn").forEach((button) => button.classList.toggle("is-current", button.dataset.open === route.app));
}
function paintLive() {
  document.querySelectorAll(".tile[data-live]").forEach((button) => {
    const lines = JSON.parse(button.dataset.live);
    if (lines.length < 2) return;
    const shown = lines[liveIndex % lines.length];
    const trackEl = button.querySelector(".live-track");
    const next = lines[(liveIndex + 1) % lines.length];
    const face = ([title, detail]) => `<span class="face"><strong>${esc(title)}</strong><em>${esc(detail)}</em></span>`;
    if (reduce) trackEl.innerHTML = face(shown);
    else {
      trackEl.innerHTML = face(shown) + face(next);
      const y = spring(0, SMOOTH);
      y.set(-(button.querySelector(".live").clientHeight || 52));
      const paint = () => {
        if (!trackEl.isConnected) return;
        trackEl.style.transform = `translate3d(0, ${y.x}px, 0)`;
        if (!y.settled) requestAnimationFrame(paint);
        else trackEl.innerHTML = face(next);
      };
      paint();
    }
    button.setAttribute("aria-label", `${button.dataset.title}. ${shown[0]}. ${shown[1]}`);
  });
  liveIndex += 1;
}
function filterTiles(event) {
  const query = event.target.value.trim().toLowerCase();
  let shown = 0;
  track.querySelectorAll(".tile").forEach((tile) => {
    const match = !query || tile.dataset.title.toLowerCase().includes(query);
    tile.hidden = !match;
    if (match) shown += 1;
  });
  track.querySelectorAll(".group").forEach((group) => {
    group.hidden = !group.querySelector(".tile:not([hidden])");
  });
  const empty = document.getElementById("empty");
  if (empty) empty.hidden = shown > 0;
}

function mountKnobs() {
  knobs.length = 0;
  sheet.querySelectorAll(".switch").forEach((button) => {
    const knob = spring(button.getAttribute("aria-pressed") === "true" ? 26 : 0, SMOOTH);
    knobs.push({ button, knob });
  });
}
function renderSheet() {
  pivots.length = 0;
  if (!route.app) return;
  sheet.innerHTML = views[route.app]();
  sheet.querySelectorAll(".pivot").forEach((root) => new Pivot(root));
  if (pivots[0] && route.pivot) pivots[0].go(route.pivot, true);
  mountKnobs();
  const focus = route.focus;
  route.focus = null;
  if (focus) document.getElementById(focus)?.focus();
  document.querySelectorAll(".rail-btn").forEach((button) => button.classList.toggle("is-current", button.dataset.open === route.app));
}

function renderOverlay() {
  const item = route.overlay;
  if (!item) return;
  if (item.kind === "review") {
    const review = state.reviews.find((entry) => entry.id === item.id);
    if (!review) { route.overlay = null; return; }
    const args = Object.entries(review.args).map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join("");
    const pending = review.state === "pending";
    overlayCard.innerHTML = `<div class="handle" id="handle"></div><h2>${pending ? "Review the exact action" : "Action details"}</h2><p>${pending ? "Approve only the displayed arguments. Approval runs this exact action in the mock and continues the agent. Completed changes cannot be undone here." : `This action is ${esc(review.state)}.`}</p><dl><dt>Tool</dt><dd>${esc(review.tool)}</dd>${args}<dt>Nonce</dt><dd>${esc(review.nonce)}</dd><dt>Digest</dt><dd>${esc(review.digest)}</dd></dl>${pending ? `<div class="inline-actions"><button class="ghost" type="button" data-act="decide" data-id="${review.id}" data-value="deny">Deny</button><button class="primary" type="button" data-act="decide" data-id="${review.id}" data-value="approve">Approve</button></div>` : `<button class="ghost" type="button" data-act="close-overlay">Close</button>`}`;
  } else if (item.kind === "schedule") {
    const current = state.automations.find((entry) => entry.id === item.id) || { name: "", goal: "", profile: "code", mode: "auto", frequency: "interval", interval: 60, preset: "weekdays", time: "09:00", days: [1, 2, 3, 4, 5], expression: "0 9 * * 1-5", zone: "Asia/Kolkata", missed: "skip", serverId: "s1", paused: false };
    overlayCard.innerHTML = `<div class="handle"></div><h2>${item.id ? "Edit schedule" : "New schedule"}</h2><form data-form="schedule"><input type="hidden" name="id" value="${esc(current.id || "")}"><label class="field-label">Name</label><input class="line-input" name="name" required value="${esc(current.name)}"><label class="field-label">Instructions</label><textarea class="area" name="goal" required>${esc(current.goal)}</textarea><label class="field-label">Server</label><select class="line" name="serverId">${state.servers.map((server) => `<option value="${server.id}" ${server.id === current.serverId ? "selected" : ""}>${esc(server.label)}</option>`).join("")}</select><label class="field-label">Profile</label><select class="line" name="profile">${profiles.map((profile) => `<option ${profile === current.profile ? "selected" : ""}>${profile}</option>`).join("")}</select><label class="field-label">Control</label><select class="line" name="mode"><option value="auto" ${current.mode === "auto" ? "selected" : ""}>Auto</option><option value="full_control" ${current.mode === "full_control" ? "selected" : ""}>Full control</option></select><label class="field-label">How often</label><select class="line" name="frequency"><option value="once">Once</option><option value="interval" ${current.frequency === "interval" ? "selected" : ""}>Interval</option><option value="calendar" ${current.frequency === "calendar" ? "selected" : ""}>Calendar</option></select><label class="field-label">Interval minutes</label><input class="line-input" name="interval" type="number" min="1" value="${esc(current.interval)}"><label class="field-label">Calendar preset</label><select class="line" name="preset">${["daily", "weekdays", "weekly", "custom"].map((preset) => `<option ${preset === current.preset ? "selected" : ""}>${preset}</option>`).join("")}</select><label class="field-label">Time</label><input class="line-input" name="time" value="${esc(current.time)}"><label class="field-label">Days</label><div class="chips">${days.map((day, index) => `<label class="chip" style="display:inline-flex;gap:6px"><input type="checkbox" name="day" value="${index}" ${current.days.includes(index) ? "checked" : ""}>${day}</label>`).join("")}</div><label class="field-label">Cron expression</label><input class="line-input" name="expression" value="${esc(current.expression)}" placeholder="0 9 * * 1-5"><label class="field-label">Time zone</label><select class="line" name="zone">${zones.map((zone) => `<option ${zone === current.zone ? "selected" : ""}>${esc(zone)}</option>`).join("")}</select><label class="field-label">Missed run</label><select class="line" name="missed"><option value="skip" ${current.missed === "skip" ? "selected" : ""}>Skip</option><option value="coalesce" ${current.missed === "coalesce" ? "selected" : ""}>Coalesce</option></select><div class="inline-actions" style="margin-top:16px"><button class="primary" type="submit">Save</button><button class="ghost" type="button" data-act="close-overlay">Cancel</button></div></form>`;
  } else if (item.kind === "memory") {
    const current = state.memories.find((entry) => entry.id === item.id) || { scope: draft.scope, serverId: "s1", project: "", title: "", body: "" };
    overlayCard.innerHTML = `<div class="handle"></div><h2>${item.id ? "Edit note" : "New note"}</h2><form data-form="memory"><input type="hidden" name="id" value="${esc(current.id || "")}"><label class="field-label">Where</label><select class="line" name="scope"><option value="shared" ${current.scope === "shared" ? "selected" : ""}>Every server</option><option value="server" ${current.scope === "server" ? "selected" : ""}>This server</option></select><label class="field-label">Server</label><select class="line" name="serverId">${state.servers.map((server) => `<option value="${server.id}" ${server.id === current.serverId ? "selected" : ""}>${esc(server.label)}</option>`).join("")}</select><label class="field-label">Project</label><input class="line-input" name="project" value="${esc(current.project)}" placeholder="Exact project name"><label class="field-label">Note</label><input class="line-input" name="title" required value="${esc(current.title)}"><textarea class="area" name="body" required>${esc(current.body)}</textarea><div class="inline-actions"><button class="primary" type="submit">Save</button><button class="ghost" type="button" data-act="close-overlay">Cancel</button></div></form>`;
  } else if (item.kind === "pair") {
    overlayCard.innerHTML = `<div class="handle"></div><h2>Pair a device</h2><p>Sample pairing. No device is contacted.</p><form data-form="pair"><label class="field-label">Name</label><input class="line-input" name="name" required placeholder="Name this device"><div class="inline-actions"><button class="primary" type="submit">Pair</button><button class="ghost" type="button" data-act="close-overlay">Cancel</button></div></form>`;
  } else if (item.kind === "confirm") {
    overlayCard.innerHTML = `<div class="handle"></div><h2>${esc(item.title)}</h2><p>${esc(item.body)}</p><div class="inline-actions"><button class="primary" type="button" data-act="confirm-yes">Confirm</button><button class="ghost" type="button" data-act="close-overlay">Cancel</button></div>`;
  } else if (item.kind === "subagent") {
    const task = state.tasks.find((entry) => entry.subagents.some((run) => run.id === item.id));
    const run = task?.subagents.find((entry) => entry.id === item.id);
    if (!run) { route.overlay = null; return; }
    overlayCard.innerHTML = `<div class="handle"></div><h2>${esc(run.title)}</h2><p class="kicker">${esc(run.state)}</p><h3 class="kicker">Activity</h3>${run.activity.map((line) => `<p>${esc(line)}</p>`).join("") || "<p>No activity yet.</p>"}<h3 class="kicker">Result</h3><p>${esc(run.result || "No result yet.")}</p><button class="ghost" type="button" data-act="copy" data-value="${esc(run.result || run.activity.join("\n"))}">Copy</button>`;
  }
}

function commit(focus) {
  save();
  applyChrome();
  const query = document.getElementById("search")?.value || "";
  const panoramaX = panorama.offset.x;
  renderStart();
  panorama.offset.snap(panoramaX);
  if (query) { const search = document.getElementById("search"); search.value = query; filterTiles({ target: search }); }
  if (route.app) { route.focus = focus || null; renderSheet(); }
  if (route.overlay) renderOverlay();
  wake();
}

const acts = {
  pick(button) {
    const group = button.dataset.group;
    const value = button.dataset.value;
    if (group === "profile") draft.profile = value;
    else if (group === "mode" && route.taskId) {
      const task = taskById(route.taskId);
      if (task.state === "running" || task.state === "waiting") { toast("Pause the task, then change control mode after active work settles."); return; }
      task.mode = value;
      commit();
      return;
    } else if (group === "mode") draft.mode = value;
    else if (group === "theme") state.theme = value;
    else if (group === "startup") state.startup = value;
    else if (group === "font") state.font = value;
    else if (group === "width") state.width = value;
    else if (group === "detail") state.detail = value;
    else if (group === "model") { state.defaultModel = value; draft.model = value; }
    if (route.taskId && group === "mode") return;
    if (["theme", "startup", "font", "width", "detail", "model"].includes(group)) { commit(); toast("Saved in this mock."); return; }
    document.querySelectorAll(`[data-group="${group}"]`).forEach((chip) => chip.setAttribute("aria-pressed", chip.dataset.value === value ? "true" : "false"));
    const help = document.querySelector(".pivot-page .help");
    if (help && group === "mode") help.textContent = modeHelp[value];
  },
  accent(button) { state.accent = button.dataset.value; commit(); },
  "font-size"(button) { state.fontSize = Number(button.dataset.value); commit(); },
  frost(button) { state.frosted = button.getAttribute("aria-pressed") !== "true"; commit(); },
  hold() { state.recoveryHold = !state.recoveryHold; commit(); toast(state.recoveryHold ? "Sample hold placed." : "Sample hold cleared."); },
  "reset-mock"() { state = seed(); draft.model = state.defaultModel; commit(); toast("Sample data restored."); },
  "open-task"(button) {
    route.app = "tasks";
    route.taskId = button.dataset.id;
    route.docId = null;
    route.pivot = 0;
    if (launch.x < 0.5) openFrom("tasks", button, route);
    else commit();
  },
  "open-doc"(button) { route.docId = button.dataset.id; commit(); },
  "open-review"(button) { route.overlay = { kind: "review", id: button.dataset.id }; showOverlay(); },
  "close-overlay"() { hideOverlay(); },
  decide(button) {
    const review = state.reviews.find((item) => item.id === button.dataset.id);
    if (!review || review.state !== "pending") return;
    review.state = button.dataset.value === "approve" ? "approved" : "denied";
    const task = taskById(review.taskId);
    if (task) {
      task.messages.push({ role: "outpost", text: review.state === "approved" ? "Approved the displayed action. The agent continues in this mock." : "Denied the displayed action. The agent stops that step in this mock.", detail: `${review.tool} · ${review.state}` });
      if (!pendingReviews(task.id).length && task.state === "waiting") task.state = "running";
    }
    hideOverlay();
    commit();
    toast(review.state === "approved" ? "Approved in this mock." : "Denied in this mock.");
  },
  pause(button) {
    const task = taskById(button.dataset.id);
    if (!task || task.state === "stopped") return;
    task.state = task.state === "paused" ? "running" : "paused";
    task.messages.push({ role: "outpost", text: task.state === "paused" ? "Paused. Active work in this mock settles." : "Resumed.", detail: task.state });
    commit();
  },
  stop(button) {
    route.confirm = () => {
      const task = taskById(button.dataset.id);
      if (!task) return;
      task.state = "stopped";
      task.messages.push({ role: "outpost", text: "Stopped. Start a new task to continue.", detail: "stopped" });
      commit();
      toast("Task stopped in this mock.");
    };
    route.overlay = { kind: "confirm", title: "Stop this task?", body: "The conversation stays. This mock will not send anything to a server." };
    showOverlay();
  },
  attach() { document.getElementById("attach")?.click(); },
  "edit-auto"(button) { route.overlay = { kind: "schedule", id: button.dataset.id || null }; showOverlay(); },
  "delete-auto"(button) {
    route.confirm = () => { state.automations = state.automations.filter((item) => item.id !== button.dataset.id); commit(); toast("Schedule deleted in this mock."); };
    route.overlay = { kind: "confirm", title: "Delete schedule?", body: "Already created tasks are not cancelled. This only removes the sample schedule." };
    showOverlay();
  },
  "toggle-auto"(button) {
    const item = state.automations.find((entry) => entry.id === button.dataset.id);
    if (!item) return;
    item.paused = !item.paused;
    button.setAttribute("aria-pressed", item.paused ? "false" : "true");
    button.setAttribute("aria-label", `${item.paused ? "Resume" : "Pause"} ${item.name}`);
    const label = button.closest("[data-auto]")?.querySelector(".kicker");
    if (label) label.textContent = item.paused ? "Paused" : "Running";
    const knob = knobs.find((entry) => entry.button === button);
    knob?.knob.tune(SMOOTH);
    knob?.knob.set(item.paused ? 0 : 26);
    save();
    renderStart();
  },
  "edit-memory"(button) { route.overlay = { kind: "memory", id: button.dataset.id || null }; showOverlay(); },
  "delete-memory"(button) {
    route.confirm = () => { state.memories = state.memories.filter((item) => item.id !== button.dataset.id); commit(); toast("Note deleted in this mock."); };
    route.overlay = { kind: "confirm", title: "Delete note?", body: "This removes the note from the mock only." };
    showOverlay();
  },
  pair() { route.overlay = { kind: "pair" }; showOverlay(); },
  subagent(button) { route.overlay = { kind: "subagent", id: button.dataset.id }; showOverlay(); },
  copy(button) {
    const text = button.dataset.value || "";
    navigator.clipboard?.writeText(text).then(() => toast("Copied."), () => toast(text));
  },
  reconnect(button) {
    const server = serverById(button.dataset.id);
    if (!server) return;
    server.connected = true;
    server.worker = "idle";
    if (server.endpoint === "No route") server.endpoint = "http://127.0.0.1:4318";
    commit();
    toast(`${server.label} connected in this mock.`);
  },
  terminal(button) { route.serverId = button.dataset.id; route.pivot = 1; commit(); },
  "setup-next"() {
    const stage = setupSteps[state.setupStage];
    if (!stage) return;
    state.terminals.setup = `${state.terminals.setup || ""}${stage[0]}\n${stage[1]}\n`;
    state.setupStage += 1;
    commit();
  },
  "reset-setup"() { state.setupStage = 0; state.terminals.setup = ""; commit(); },
  check() {
    if (checking) return;
    checking = true;
    const button = document.getElementById("check-updates");
    const barHost = document.getElementById("meter");
    if (button) { button.disabled = true; button.textContent = "Checking"; }
    if (barHost) barHost.hidden = false;
    meter.snap(0);
    meter.set(1);
  },
  goto(button) {
    hideOverlay();
    route.taskId = null;
    route.docId = null;
    route.app = button.dataset.app;
    route.pivot = Number(button.dataset.pivot || 0);
    shellScale.style.background = colorFor(route.app);
    commit();
  },
  provider(button) {
    const provider = state.providers.find((item) => item.id === button.dataset.id);
    if (!provider) return;
    provider.connected = !provider.connected;
    commit();
    toast(provider.connected ? "Signed in for this mock. No account was contacted." : "Signed out in this mock.");
  },
  "confirm-yes"() { const run = route.confirm; route.confirm = null; hideOverlay(); run?.(); },
  "filter-history"() {},
};

const forms = {
  create(data) {
    const goal = String(data.get("goal") || "").trim();
    if (!goal) { document.getElementById("goal")?.focus(); return; }
    const task = {
      id: nid("t"), serverId: "s1", title: goal, profile: draft.profile, mode: draft.mode, model: String(data.get("model") || draft.model),
      state: "running", messages: [{ role: "you", text: goal, detail: `${cap(draft.profile)} · ${draft.mode === "auto" ? "Auto" : "Full control"}` }, { role: "outpost", text: draft.mode === "auto" ? "Started. Routine work can run. Sensitive actions will ask first." : "Started. Actions run without individual approvals. Recovery holds still apply.", detail: "Sample reply. Nothing was sent." }],
      attachments: [], files: [], changes: [], pages: [], subagents: [],
    };
    state.tasks.unshift(task);
    route.taskId = task.id;
    route.pivot = 0;
    commit();
    toast("Task started in this mock.");
  },
  follow(data, form) {
    const task = taskById(form.dataset.id);
    const text = String(data.get("text") || "").trim();
    if (!task || task.state === "stopped" || !text) return;
    task.messages.push({ role: "you", text });
    task.messages.push({ role: "outpost", text: task.state === "waiting" ? "A review is still open. Decide that action before the next step." : "Noted. This mock keeps the reply here and does not run it.", detail: task.state });
    commit("follow");
  },
  terminal(data, form) {
    const id = form.dataset.id;
    const command = String(data.get("command") || "").trim();
    if (!command) return;
    const log = state.terminals[id] || (state.terminals[id] = []);
    log.push(`$ ${command}`);
    const server = serverById(id);
    if (command === "help") log.push("help  status  tasks  clear");
    else if (command === "status") log.push(`${server?.label || id}  ${server?.connected ? "connected" : "idle"}  sequence ${server?.sequence ?? "-"}`);
    else if (command === "tasks") log.push(state.tasks.filter((item) => item.serverId === id).map((item) => `${item.state}  ${item.title}`).join("\n") || "none");
    else if (command === "clear") state.terminals[id] = [];
    else log.push("Unknown command. Try help.");
    commit();
  },
  schedule(data) {
    const name = String(data.get("name") || "").trim();
    const goal = String(data.get("goal") || "").trim();
    const interval = Math.max(1, Number(data.get("interval")) || 1);
    if (!name || !goal) return;
    const record = {
      id: String(data.get("id") || "") || nid("u"), serverId: String(data.get("serverId")), name, goal,
      profile: String(data.get("profile")), mode: String(data.get("mode")), frequency: String(data.get("frequency")),
      interval, preset: String(data.get("preset")), time: String(data.get("time") || "09:00"),
      days: data.getAll("day").map(Number), expression: String(data.get("expression") || ""),
      zone: String(data.get("zone")), missed: String(data.get("missed")), paused: false,
    };
    const index = state.automations.findIndex((item) => item.id === record.id);
    if (index >= 0) {
      record.paused = state.automations[index].paused;
      state.automations[index] = record;
    } else state.automations.unshift(record);
    hideOverlay();
    commit();
    toast("Schedule saved in this mock.");
  },
  memory(data) {
    const title = String(data.get("title") || "").trim();
    const body = String(data.get("body") || "").trim();
    if (!title || !body) return;
    const record = { id: String(data.get("id") || "") || nid("m"), scope: String(data.get("scope")), serverId: String(data.get("serverId")), project: String(data.get("project") || "").trim(), title, body, updated: Date.now() };
    const index = state.memories.findIndex((item) => item.id === record.id);
    if (index >= 0) state.memories[index] = record;
    else state.memories.unshift(record);
    hideOverlay();
    commit();
    toast("Note kept in this mock.");
  },
  pair(data) {
    const name = String(data.get("name") || "").trim();
    if (!name) return;
    state.devices.push({ id: nid("d"), name, paired: true, here: false });
    hideOverlay();
    commit();
    toast("Device paired in this mock.");
  },
};

function onAct(event) {
  const button = event.target.closest("[data-act]");
  if (!button || button.disabled) return;
  if (button.dataset.act === "filter-history") return;
  acts[button.dataset.act]?.(button);
}
function onSubmit(event) {
  const form = event.target.closest("form[data-form]");
  if (!form) return;
  event.preventDefault();
  forms[form.dataset.form]?.(new FormData(form), form);
}
function onFilter(event) {
  if (event.target.id !== "history-filter") return;
  const query = event.target.value.trim().toLowerCase();
  const items = state.tasks.filter((item) => !query || `${item.title} ${item.profile} ${item.state} ${serverById(item.serverId)?.label || ""}`.toLowerCase().includes(query));
  const list = document.getElementById("history-list");
  if (list) list.innerHTML = taskList(items, "No tasks match.");
}
function onFile(event) {
  if (event.target.id !== "attach") return;
  const file = event.target.files?.[0];
  const task = taskById(route.taskId);
  if (!file || !task) return;
  task.attachments.push(file.name);
  task.messages.push({ role: "you", text: `Attached ${file.name}`, detail: "The file stays in this mock." });
  commit();
}

function showOverlay() {
  renderOverlay();
  overlay.hidden = false;
  overlayHide = false;
  overlayO.set(1);
  overlayY.tune(SMOOTH);
  overlayY.set(0);
}
function hideOverlay() {
  route.overlay = null;
  overlayO.set(0);
  overlayY.set(36);
  overlayHide = true;
  wake();
}

function openFrom(id, element, extra = {}) {
  if (launch.target === 1 && launch.x > 0.2 && route.app) {
    route = { ...route, app: id, pivot: extra.pivot || 0, taskId: extra.taskId || null, docId: null, focus: id === "tasks" && !extra.taskId ? "goal" : null };
    shellScale.style.background = colorFor(id);
    commit(route.focus);
    return;
  }
  sourceEl?.classList.remove("is-source");
  sourceEl = element;
  origin = element.getBoundingClientRect();
  route = { app: id, pivot: extra.pivot || 0, taskId: extra.taskId || null, docId: null, serverId: route.serverId || "s1", overlay: null, focus: id === "tasks" && !extra.taskId ? "goal" : null };
  shell.hidden = false;
  shellScale.style.background = colorFor(id);
  renderSheet();
  element.classList.add("is-source");
  clearTimeout(hideTimer);
  launch.tune(SMOOTH);
  launch.set(1);
  renderMotion();
}
function closeApp() {
  if (!route.app || launch.target === 0 && launch.x < 0.01) return;
  if (route.overlay) { hideOverlay(); return; }
  if (route.docId) { route.docId = null; renderSheet(); return; }
  if (route.taskId) { route.taskId = null; route.pivot = 0; renderSheet(); return; }
  const fresh = document.querySelector(`.tile[data-open="${route.app}"]`) || document.querySelector(`[data-open="${route.app}"]`);
  if (fresh) sourceEl = fresh;
  if (sourceEl?.isConnected) origin = sourceEl.getBoundingClientRect();
  launch.tune(SMOOTH);
  launch.set(0);
  renderMotion();
}
function concealShell() {
  const finish = () => {
    if (launch.target !== 0 || !launch.settled) return;
    shell.hidden = true;
    sourceEl?.classList.remove("is-source");
    route.app = null;
    route.taskId = null;
    route.docId = null;
    save();
    document.querySelectorAll(".rail-btn").forEach((button) => button.classList.remove("is-current"));
  };
  if (!reduce) { finish(); return; }
  clearTimeout(hideTimer);
  hideTimer = setTimeout(() => { hideTimer = 0; finish(); }, 180);
}

function renderMotion() {
  const p = launch.x;
  if (reduce) {
    shellScale.style.transform = "none";
    shell.style.opacity = p > 0.5 ? "1" : "0";
    sheet.style.opacity = "1";
    back.style.opacity = p > 0.5 ? "1" : "0";
  } else if (origin) {
    shell.style.opacity = "1";
    const scaleX = origin.width / window.innerWidth;
    const scaleY = origin.height / window.innerHeight;
    shellScale.style.transform = `translate3d(${origin.x * (1 - p)}px, ${origin.y * (1 - p)}px, 0) scale(${scaleX + (1 - scaleX) * p}, ${scaleY + (1 - scaleY) * p})`;
    sheet.style.opacity = String(clamp((p - 0.62) / 0.28, 0, 1));
    back.style.opacity = String(clamp((p - 0.42) / 0.22, 0, 1));
  }
  const open = (p > 0.45 && launch.target === 1) || p > 0.7;
  back.style.pointerEvents = open ? "auto" : "none";
  back.tabIndex = open ? 0 : -1;
  shell.style.pointerEvents = p > 0.08 ? "auto" : "none";
  document.querySelector(".stage").inert = launch.target === 1 && p > 0.35;
  if (launch.settled && launch.target === 0 && p < 0.01) concealShell();
  else if (p > 0.02) sourceEl?.classList.add("is-source");
  if (route.focus && p > 0.9) { document.getElementById(route.focus)?.focus(); route.focus = null; }
  for (const item of pivots) if (item.root.isConnected) item.render();
  panorama.render();
  for (const item of knobs) if (item.button.isConnected) item.button.querySelector(".switch-knob").style.transform = `translate3d(${item.knob.x}px, 0, 0)`;
  const bar = document.getElementById("meter-bar");
  if (bar) bar.style.transform = `scaleX(${meter.x})`;
  if (checking && meter.settled && meter.target === 1) {
    checking = false;
    const button = document.getElementById("check-updates");
    const host = document.getElementById("meter");
    if (button) { button.disabled = false; button.textContent = "Check for updates"; }
    if (host) host.hidden = true;
    meter.snap(0);
    toast("Sample check. Already up to date.");
  }
  toastEl.style.opacity = String(toastOpacity.x);
  toastEl.style.transform = `translate3d(0, ${toastY.x}px, 0)`;
  scrim.style.opacity = String(overlayO.x);
  overlayCard.style.transform = `translate3d(0, ${overlayY.x}px, 0)`;
  overlayCard.style.opacity = String(overlayO.x);
  if (overlayHide && overlayO.settled && overlayY.settled) { overlay.hidden = true; overlayHide = false; }
}

const panorama = new Panorama();
function bootRail() {
  const root = document.getElementById("rail-apps");
  const icons = {
    tasks: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M8 6h11M8 12h11M8 18h11"/><path d="M4.5 6h.5M4.5 12h.5M4.5 18h.5"/></svg>',
    machines: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="6"/><rect x="3" y="14" width="18" height="6"/></svg>',
    library: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M7 3.5h8l4 4V20.5H7z"/><path d="M15 3.5V8h4"/></svg>',
    automations: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="12" cy="12" r="8"/><path d="M12 8v4.5l3 2"/></svg>',
    memory: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M7 3.5h10v17l-5-3-5 3z"/></svg>',
    review: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M12 3.5 5 6.5v5.2c0 4.2 2.8 7.2 7 8.8 4.2-1.6 7-4.6 7-8.8V6.5z"/></svg>',
  };
  for (const id of ["tasks", "machines", "library", "automations", "memory", "review"]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "rail-btn";
    button.dataset.open = id;
    button.setAttribute("aria-label", apps[id].title);
    button.innerHTML = icons[id];
    bindPress(button, () => openFrom(id, button));
    root.appendChild(button);
  }
}

document.getElementById("sheet").addEventListener("click", onAct);
document.getElementById("overlay").addEventListener("click", (event) => {
  if (event.target === scrim) { hideOverlay(); return; }
  onAct(event);
});
document.getElementById("sheet").addEventListener("submit", onSubmit);
document.getElementById("overlay").addEventListener("submit", onSubmit);
document.getElementById("sheet").addEventListener("input", onFilter);
document.getElementById("sheet").addEventListener("change", onFile);
document.getElementById("logo").addEventListener("click", () => { if (route.app) closeApp(); });
document.getElementById("power").addEventListener("click", () => toast("Outpost keeps running on the server. This mock stays open."));
back.addEventListener("click", closeApp);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeApp();
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (route.app) closeApp();
    document.getElementById("search")?.focus();
  }
});
window.addEventListener("resize", () => { for (const item of pivots) if (item.root.isConnected) item.offset.snap(-item.index * item.width()); renderMotion(); });

let edge = null;
sheet.addEventListener("pointerdown", (event) => {
  if (!(route.taskId || route.docId) || event.clientX > 28 || event.button !== 0) return;
  edge = { id: event.pointerId, x: event.clientX, dx: 0 };
});
sheet.addEventListener("pointermove", (event) => {
  if (!edge || edge.id !== event.pointerId) return;
  edge.dx = Math.max(0, event.clientX - edge.x);
  sheet.style.transform = `translate3d(${edge.dx}px, 0, 0)`;
});
sheet.addEventListener("pointerup", (event) => {
  if (!edge || edge.id !== event.pointerId) return;
  const go = edge.dx > 90;
  edge = null;
  sheet.style.transform = "";
  if (go) closeApp();
});

applyChrome();
bootRail();
bindPress(document.querySelector('[data-open="settings"]'), () => openFrom("settings", document.querySelector('[data-open="settings"]')));
renderStart();
renderMotion();
try {
  const last = JSON.parse(sessionStorage.getItem("outpost.metro.route") || "null");
  if (state.startup === "last" && last?.app && apps[last.app]) {
    const opener = document.querySelector(`.rail-btn[data-open="${last.app}"]`) || document.querySelector(`[data-open="${last.app}"]`);
    if (opener) openFrom(last.app, opener, last);
  }
} catch { /* ignore */ }
