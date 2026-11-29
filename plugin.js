// App Badges: an OpenDeck key that launches an app and shows its unread count
// as a red badge in the top-right corner.
//
// Counts come from com.canonical.Unity.LauncherEntry "Update" signals on the
// session bus (Telegram, Discord and most Electron/Qt apps send them; KDE's
// taskbar badges use the same thing). Apps only send on change, so the last
// known counts are saved to ~/.cache/opendeck-appbadges.json.
//
// Runs on the host (see start.sh). No dependencies: Node 22 built-in WebSocket.

"use strict";
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const HOME = os.homedir();
const CACHE = path.join(HOME, ".cache", "opendeck-appbadges.json");
const log = (...a) => console.error("[appbadges]", ...a);

// ---------- args / websocket ----------
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const port = arg("-port"), pluginUUID = arg("-pluginUUID"), registerEvent = arg("-registerEvent");
if (!port || !pluginUUID || !registerEvent) { log("missing OpenDeck arguments"); process.exit(1); }

const ws = new WebSocket(`ws://127.0.0.1:${port}`);
const send = (o) => { try { ws.send(JSON.stringify(o)); } catch (e) { log("send failed", e.message); } };
ws.onopen = () => send({ event: registerEvent, uuid: pluginUUID });
ws.onclose = () => process.exit(0);
ws.onerror = (e) => log("websocket error", e.message || e);

// ---------- desktop entries & icons ----------
const DATA_DIRS = [
  path.join(HOME, ".local/share"),
  path.join(HOME, ".local/share/flatpak/exports/share"),
  "/var/lib/flatpak/exports/share",
  "/usr/local/share",
  "/usr/share",
];

function parseDesktop(file) {
  const out = {};
  let inMain = false;
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (line.startsWith("[")) { inMain = line.trim() === "[Desktop Entry]"; continue; }
    if (!inMain) continue;
    const m = line.match(/^([A-Za-z-]+)=(.*)$/);
    if (m && !(m[1] in out)) out[m[1]] = m[2];
  }
  return out;
}

function listApps() {
  const seen = new Map();
  for (const d of DATA_DIRS) {
    let files = [];
    try { files = fs.readdirSync(path.join(d, "applications")); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".desktop")) continue;
      const id = f.slice(0, -8);
      if (seen.has(id)) continue;
      try {
        const e = parseDesktop(path.join(d, "applications", f));
        if (e.Type !== "Application" || e.NoDisplay === "true" || e.Hidden === "true") continue;
        seen.set(id, { id, name: e.Name || id, icon: e.Icon || "", file: path.join(d, "applications", f) });
      } catch { /* unreadable */ }
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// The desktop's icon theme: KDE (kdeglobals), GNOME & co. (gsettings), or the
// GTK settings files. Tried in the order that fits XDG_CURRENT_DESKTOP; falls
// back to "hicolor", which every system has. Re-read at most once a minute.
function themeFromKde() {
  try {
    const m = fs.readFileSync(path.join(HOME, ".config/kdeglobals"), "utf8").match(/^\[Icons\][^[]*?^Theme=(.+)$/m);
    return m ? m[1].trim() : null;
  } catch { return null; }
}
function themeFromGsettings() {
  try {
    const out = require("child_process").execFileSync("gsettings", ["get", "org.gnome.desktop.interface", "icon-theme"],
      { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    return out.trim().replace(/^'(.*)'$/, "$1") || null;
  } catch { return null; }
}
function themeFromGtkIni() {
  for (const v of ["gtk-4.0", "gtk-3.0"]) {
    try {
      const m = fs.readFileSync(path.join(HOME, ".config", v, "settings.ini"), "utf8").match(/^gtk-icon-theme-name\s*=\s*(.+)$/m);
      if (m) return m[1].trim().replace(/^"(.*)"$/, "$1");
    } catch { /* next */ }
  }
  return null;
}
let themeCache = null, themeTime = 0;
function iconTheme() {
  if (themeCache && Date.now() - themeTime < 60000) return themeCache;
  const kde = /KDE/i.test(process.env.XDG_CURRENT_DESKTOP || "");
  const order = kde ? [themeFromKde, themeFromGsettings, themeFromGtkIni] : [themeFromGsettings, themeFromGtkIni, themeFromKde];
  themeCache = "hicolor";
  for (const f of order) { const t = f(); if (t) { themeCache = t; break; } }
  themeTime = Date.now();
  return themeCache;
}

function findIcon(name) {
  if (!name) return null;
  if (name.startsWith("/")) return fs.existsSync(name) ? name : null;
  const themes = [iconTheme(), "hicolor"];
  const roots = [path.join(HOME, ".local/share/icons"), path.join(HOME, ".icons"), ...DATA_DIRS.map((d) => path.join(d, "icons"))];
  // prefer scalable SVG, then the biggest PNG
  const sizes = ["scalable", "512x512", "256x256", "192x192", "128x128", "96x96", "64x64", "48x48"];
  for (const t of themes) for (const r of roots) {
    const base = path.join(r, t);
    if (!fs.existsSync(base)) continue;
    for (const s of sizes) for (const sub of [`${s}/apps`, `apps/${s}`]) for (const ext of [".svg", ".png"]) {
      const p = path.join(base, sub, name + ext);
      if (fs.existsSync(p)) return p;
    }
  }
  for (const d of DATA_DIRS) for (const ext of [".svg", ".png"]) {
    const p = path.join(d, "pixmaps", name + ext);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

const iconCache = new Map(); // path -> data URL
function iconDataUrl(p) {
  if (!p) return null;
  if (!iconCache.has(p)) {
    try {
      const mime = p.endsWith(".svg") ? "image/svg+xml" : "image/png";
      iconCache.set(p, `data:${mime};base64,${fs.readFileSync(fs.realpathSync(p)).toString("base64")}`);
    } catch (e) { log("icon read failed", p, e.message); iconCache.set(p, null); }
  }
  return iconCache.get(p);
}

// ---------- counts ----------
let counts = {};
try { counts = JSON.parse(fs.readFileSync(CACHE, "utf8")); } catch { /* first run */ }
let saveTimer = null;
function saveCounts() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(path.dirname(CACHE), { recursive: true }); fs.writeFileSync(CACHE, JSON.stringify(counts)); }
    catch (e) { log("cache write failed", e.message); }
  }, 500);
}

function setCount(appId, props) {
  const before = JSON.stringify(counts[appId]);
  const cur = { count: 0, visible: false, ...counts[appId] };  // copy: compare old vs new
  if ("count" in props) cur.count = props.count;
  if ("visible" in props) cur.visible = props.visible;
  counts[appId] = cur;
  if (JSON.stringify(cur) === before) return;
  saveCounts();
  for (const [ctx, k] of keys) if (k.settings.app === appId) render(ctx);
}

// dbus-monitor output, one signal at a time:
//   signal ... member=Update
//      string "application://org.telegram.desktop.desktop"
//      ... string "count"  /  variant int64 44  /  string "count-visible"  /  variant boolean true
function startMonitor() {
  const mon = spawn("dbus-monitor", ["--session", "type='signal',interface='com.canonical.Unity.LauncherEntry',member='Update'"]);
  let buf = "", app = null, expect = null;
  mon.stdout.on("data", (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      let m;
      if (line.startsWith("signal ")) { app = null; expect = null; }
      else if (!app && (m = line.match(/^string "application:\/\/(.+?)(?:\.desktop)?"$/))) app = m[1];
      else if (app && line === 'string "count"') expect = "count";
      else if (app && line === 'string "count-visible"') expect = "visible";
      else if (app && expect === "count" && (m = line.match(/^variant\s+u?int(?:64|32)\s+(-?\d+)/))) { setCount(app, { count: Number(m[1]) }); expect = null; }
      else if (app && expect === "visible" && (m = line.match(/^variant\s+boolean\s+(true|false)/))) { setCount(app, { visible: m[1] === "true" }); expect = null; }
    }
  });
  mon.on("exit", (code) => { log("dbus-monitor exited", code, "- restarting in 5 s"); setTimeout(startMonitor, 5000); });
  process.on("exit", () => mon.kill());
}
startMonitor();

// ---------- keys ----------
const keys = new Map(); // context -> { settings }

function esc(s) { return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }

function render(ctx) {
  const k = keys.get(ctx);
  if (!k) return;
  const appId = k.settings.app;
  const app = appId ? listApps().find((a) => a.id === appId) : null;
  const icon = iconDataUrl(k.settings.icon || findIcon(app && app.icon));
  const c = counts[appId];
  const n = c && c.visible ? c.count : 0;

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="144" height="144" viewBox="0 0 144 144">`;
  svg += icon
    ? `<image x="16" y="16" width="112" height="112" href="${icon}" xlink:href="${icon}" preserveAspectRatio="xMidYMid meet"/>`
    : `<rect x="16" y="16" width="112" height="112" rx="24" fill="#3a3a44"/><text x="72" y="84" font-family="sans-serif" font-size="22" fill="#ddd" text-anchor="middle">${esc(app ? app.name : "pick app")}</text>`;
  if (n > 0) {
    const label = n > 99 ? "99+" : String(n);
    const w = label.length === 1 ? 46 : label.length === 2 ? 56 : 70; // pill grows with digits
    const x = 140 - w, h = 46;
    svg += `<rect x="${x}" y="4" width="${w}" height="${h}" rx="${h / 2}" fill="#e5383b" stroke="#1b1b1f" stroke-width="3"/>`;
    svg += `<text x="${x + w / 2}" y="${4 + h / 2 + 11}" font-family="Inter, 'Noto Sans', sans-serif" font-weight="700" font-size="31" fill="#fff" text-anchor="middle">${label}</text>`;
  }
  svg += "</svg>";
  send({ event: "setImage", context: ctx, payload: { image: "data:image/svg+xml;base64," + Buffer.from(svg).toString("base64"), target: 0 } });
}

function launch(appId) {
  if (!appId) return;
  const p = spawn("gtk-launch", [appId], { detached: true, stdio: "ignore" });
  p.on("error", (e) => log("launch failed", appId, e.message));
  p.unref();
}

ws.onmessage = (ev) => {
  let msg;
  try { msg = JSON.parse(ev.data); } catch { return; }
  const { event, context, payload } = msg;
  switch (event) {
    case "willAppear":
      keys.set(context, { settings: (payload && payload.settings) || {} });
      render(context);
      break;
    case "willDisappear":
      keys.delete(context);
      break;
    case "didReceiveSettings":
      keys.set(context, { settings: (payload && payload.settings) || {} });
      render(context);
      break;
    case "keyDown":
      launch((keys.get(context) || {}).settings?.app || payload?.settings?.app);
      break;
    case "propertyInspectorDidAppear":
    case "sendToPlugin":
      send({
        event: "sendToPropertyInspector", context, action: msg.action,
        payload: { apps: listApps().map(({ id, name }) => ({ id, name })), counts },
      });
      break;
  }
};

// Redraw all keys when the icon theme changes (checked once a minute).
let lastTheme = iconTheme();
setInterval(() => {
  const t = iconTheme();
  if (t !== lastTheme) { log("icon theme changed:", lastTheme, "->", t); lastTheme = t; for (const ctx of keys.keys()) render(ctx); }
}, 60000);

log("started");
