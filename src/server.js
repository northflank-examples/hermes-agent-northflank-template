"use strict";

// Northflank wrapper for Hermes Agent.
//
// This is the container's main process. Northflank's env-injector is PID 1, so
// the image's s6-overlay supervisor cannot run; instead this process starts and
// supervises `hermes dashboard` (loopback only) and `hermes gateway run`.
//
// Listens on Northflank's $PORT and is the container's only public surface:
//   /healthz            public health probe (no secrets)
//   /login, /logout     SETUP_PASSWORD login (signed HttpOnly cookie)
//   /setup              first-run wizard: provider, key, model, channels
//   /setup/api/*        wizard backend (runs `hermes config set`, restarts gateway)
//   everything else     reverse-proxied (HTTP + WebSocket) to the native Hermes
//                       dashboard on 127.0.0.1:9119
//
// The Hermes dashboard runs in loopback mode: no auth of its own, and it only
// accepts Host/Origin values naming 127.0.0.1. This wrapper is the auth boundary,
// so it rewrites Host/Origin on the way in and enforces its own same-origin
// check on state-changing requests and WebSocket upgrades.
//
// Only Node built-ins are used, so it runs on the Node already in the Hermes image.

const http = require("node:http");
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

const auth = require("./auth");
const setup = require("./setup");
const pages = require("./pages");
const { Supervised } = require("./supervisor");

const PORT = Number.parseInt(process.env.PORT || "8080", 10);
const SETUP_PASSWORD = (process.env.SETUP_PASSWORD || "").trim();
const SESSION_KEY = SETUP_PASSWORD ? auth.sessionKey(SETUP_PASSWORD, process.env.SETUP_SESSION_SECRET || "") : null;
const HERMES_HOME = process.env.HERMES_HOME || "/opt/data";
const HERMES_BIN = process.env.HERMES_BIN || "hermes";
const DASH_HOST = "127.0.0.1";
const DASH_PORT = Number.parseInt(process.env.HERMES_DASHBOARD_PORT || "9119", 10);
const DASH_AUTHORITY = `${DASH_HOST}:${DASH_PORT}`;
const STATE_DIR = path.join(HERMES_HOME, ".northflank");
const SETUP_FILE = path.join(STATE_DIR, "setup.json");
const ENV_FILE = path.join(HERMES_HOME, ".env");

const SUPERVISE = process.env.NF_SUPERVISE !== "0";

const limiter = new auth.LoginLimiter();
let setupBusy = false;

const log = (...args) => console.log("[wrapper]", ...args);

// ---------------------------------------------------------------------------
// Hermes child processes

// Environment for every Hermes process we launch. The wrapper's own secrets are
// removed, and HERMES_DASHBOARD_PUBLIC_URL too: it would switch on Hermes's own
// dashboard auth gate, and with no auth provider the dashboard refuses to start.
function childEnv() {
  const env = { ...process.env, HOME: HERMES_HOME, HERMES_GATEWAY_NO_SUPERVISE: "1" };
  for (const k of ["SETUP_PASSWORD", "SETUP_SESSION_SECRET", "HERMES_DASHBOARD_PUBLIC_URL", "NF_SUPERVISE", "PORT"]) {
    delete env[k];
  }
  return env;
}

const dashboard = new Supervised({
  name: "dashboard",
  command: HERMES_BIN,
  // Same flags as upstream's v0.23.6 s6 dashboard service, bound to loopback.
  // (`dashboard --external-supervisor` only exists on Hermes main, not v0.23.6.
  // Re-check flags against the pinned tag when bumping HERMES_VERSION.)
  args: ["dashboard", "--host", DASH_HOST, "--port", String(DASH_PORT), "--no-open"],
  env: childEnv(),
  cwd: HERMES_HOME,
  fatalExitCodes: [78], // EX_CONFIG: Hermes refuses this configuration; restarting won't help
});

const gateway = new Supervised({
  name: "gateway",
  command: HERMES_BIN,
  // --replace: take over from any stray gateway holding the lock for this HERMES_HOME.
  // --external-supervisor: restart requests (dashboard button, `hermes gateway
  //   restart`, /restart in chat) make the gateway exit so we relaunch it.
  args: ["gateway", "run", "--replace", "--external-supervisor"],
  env: childEnv(),
  cwd: HERMES_HOME,
  fatalExitCodes: [78],
});

// Gateway runtime files persist on the volume across containers. A stale
// control socket is fatal at gateway startup (v0.23.4+), and upstream's s6 boot
// step that normally clears them does not run without s6. No Hermes process
// can be running yet when this is called, so removing them is safe.
function clearStaleGatewayFiles() {
  const names = ["gateway.pid", "gateway.lock", "gateway.sock", "processes.json"];
  const dirs = [HERMES_HOME];
  try {
    for (const d of fs.readdirSync(path.join(HERMES_HOME, "profiles"), { withFileTypes: true })) {
      if (d.isDirectory()) dirs.push(path.join(HERMES_HOME, "profiles", d.name));
    }
  } catch {
    // no profiles
  }
  for (const dir of dirs) {
    for (const n of names) {
      try {
        fs.unlinkSync(path.join(dir, n));
      } catch {
        // not present
      }
    }
  }
}

// ---------------------------------------------------------------------------
// State helpers

function readSetupState() {
  try {
    return JSON.parse(fs.readFileSync(SETUP_FILE, "utf8"));
  } catch {
    return null;
  }
}

function writeSetupState(state) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${SETUP_FILE}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, SETUP_FILE);
}

// Names (never values) of keys that already have a non-empty value, either in
// $HERMES_HOME/.env or in the container environment. Lets /setup say "already
// set; leave blank to keep".
function configuredKeyNames(names) {
  const present = new Set();
  try {
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
      if (m && m[2].trim() && !/^(['"])\1$/.test(m[2].trim())) present.add(m[1]);
    }
  } catch {
    // no .env yet
  }
  const out = {};
  for (const n of names) out[n] = present.has(n) || Boolean((process.env[n] || "").trim());
  return out;
}

function runHermes(args, secrets = []) {
  return new Promise((resolve) => {
    execFile(
      HERMES_BIN,
      args,
      { env: childEnv(), cwd: HERMES_HOME, timeout: 120_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : 1) : 0;
        const output = setup.redact(`${stdout || ""}${stderr || ""}`.trim(), secrets);
        resolve({ code, output: err && !output ? setup.redact(String(err.message), secrets) : output });
      },
    );
  });
}

function dashboardStatus(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: DASH_HOST, port: DASH_PORT, path: "/api/status", headers: { host: DASH_AUTHORITY }, timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          if (body.length < 256 * 1024) body += c;
        });
        res.on("end", () => {
          try {
            resolve({ reachable: true, status: JSON.parse(body) });
          } catch {
            resolve({ reachable: res.statusCode < 500, status: null });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve({ reachable: false, status: null }));
  });
}

// ---------------------------------------------------------------------------
// HTTP helpers

function send(res, status, body, headers = {}) {
  if (res.headersSent) return res.end();
  res.writeHead(status, { "cache-control": "no-store", ...headers });
  res.end(body);
}

const sendHtml = (res, status, html, headers = {}) =>
  send(res, status, html, { "content-type": "text/html; charset=utf-8", ...headers });

const sendJson = (res, status, obj, headers = {}) =>
  send(res, status, JSON.stringify(obj), { "content-type": "application/json", ...headers });

function redirect(res, location, headers = {}) {
  send(res, 303, "", { location, ...headers });
}

function readBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function isAuthed(req) {
  if (!SESSION_KEY) return false;
  const token = auth.parseCookies(req.headers.cookie)[auth.COOKIE_NAME];
  return auth.verifySession(SESSION_KEY, token);
}

const wantsHtml = (req) => String(req.headers.accept || "").includes("text/html");

// ---------------------------------------------------------------------------
// Reverse proxy to the Hermes dashboard

const DROP_REQUEST_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "origin",
  "cookie",
  "forwarded",
  "x-real-ip",
]);

function upstreamHeaders(req) {
  const out = {};
  for (const [name, value] of Object.entries(req.headers)) {
    // X-Forwarded-* would be trusted by uvicorn (we connect from loopback) and
    // make Hermes build https/public URLs for a loopback listener.
    if (DROP_REQUEST_HEADERS.has(name) || name.startsWith("x-forwarded-")) continue;
    out[name] = value;
  }
  out.host = DASH_AUTHORITY;
  if (req.headers.origin) out.origin = `http://${DASH_AUTHORITY}`;
  const cookie = auth.stripCookie(req.headers.cookie);
  if (cookie) out.cookie = cookie;
  return out;
}

const LOOPBACK_PREFIXES = [`http://${DASH_AUTHORITY}`, `http://localhost:${DASH_PORT}`];

function downstreamHeaders(headers) {
  const out = { ...headers };
  delete out.connection;
  delete out["keep-alive"];
  delete out["transfer-encoding"];
  if (typeof out.location === "string") {
    for (const prefix of LOOPBACK_PREFIXES) {
      if (out.location.startsWith(prefix)) out.location = out.location.slice(prefix.length) || "/";
    }
  }
  return out;
}

function proxyHttp(req, res) {
  const upstream = http.request(
    { host: DASH_HOST, port: DASH_PORT, method: req.method, path: req.url, headers: upstreamHeaders(req) },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, downstreamHeaders(upRes.headers));
      upRes.pipe(res);
      upRes.on("error", () => res.destroy());
    },
  );
  upstream.on("error", (err) => {
    if (res.headersSent) return res.destroy();
    if (wantsHtml(req)) return sendHtml(res, 503, pages.startingPage(), { "retry-after": "3" });
    sendJson(res, 503, { error: "hermes dashboard unavailable", detail: err.code || String(err) }, { "retry-after": "3" });
  });
  res.on("close", () => {
    if (!res.writableFinished) upstream.destroy();
  });
  req.pipe(upstream);
}

function rejectUpgrade(socket, status, reason) {
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

function proxyUpgrade(req, socket, head) {
  socket.on("error", () => socket.destroy());
  if (!SETUP_PASSWORD || !isAuthed(req)) return rejectUpgrade(socket, 401, "Unauthorized");
  if (!auth.originAllowed(req)) return rejectUpgrade(socket, 403, "Forbidden");

  const upstream = net.connect(DASH_PORT, DASH_HOST);
  upstream.on("connect", () => {
    const headers = { ...upstreamHeaders(req), connection: "Upgrade", upgrade: req.headers.upgrade || "websocket" };
    const lines = [`${req.method} ${req.url} HTTP/1.1`];
    for (const [name, value] of Object.entries(headers)) {
      for (const v of Array.isArray(value) ? value : [value]) lines.push(`${name}: ${v}`);
    }
    upstream.write(lines.join("\r\n") + "\r\n\r\n");
    if (head && head.length) upstream.write(head);
    socket.setTimeout(0);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    upstream.setNoDelay(true);
    socket.pipe(upstream);
    upstream.pipe(socket);
  });
  upstream.on("error", () => socket.destroy());
  upstream.on("close", () => socket.destroy());
  socket.on("close", () => upstream.destroy());
}

// ---------------------------------------------------------------------------
// Routes

async function handleHealthz(res) {
  const dash = await dashboardStatus(1500);
  const s = dash.status || {};
  sendJson(res, 200, {
    ok: true,
    configured: Boolean(readSetupState()),
    setupPasswordSet: Boolean(SETUP_PASSWORD),
    dashboard: { reachable: dash.reachable, process: dashboard.status() },
    gateway: { running: s.gateway_running ?? null, state: s.gateway_state ?? null, process: gateway.status() },
    hermesVersion: s.version ?? null,
  });
}

async function handleLogin(req, res, url) {
  const next = auth.safeNext(url.searchParams.get("next"));
  if (req.method === "GET" || req.method === "HEAD") {
    if (isAuthed(req)) return redirect(res, next);
    return sendHtml(res, 200, pages.loginPage({ next }));
  }
  if (req.method !== "POST") return send(res, 405, "Method not allowed");
  if (!auth.originAllowed(req)) return send(res, 403, "Forbidden");

  const ip = auth.clientIp(req);
  if (limiter.blocked(ip)) {
    return sendHtml(res, 429, pages.loginPage({ next, error: "Too many attempts. Try again in a few minutes." }));
  }
  let form;
  try {
    form = new URLSearchParams(await readBody(req, 8 * 1024));
  } catch {
    return send(res, 400, "Bad request");
  }
  const target = auth.safeNext(form.get("next") || next);
  if (!auth.passwordMatches(form.get("password"), SETUP_PASSWORD)) {
    limiter.fail(ip);
    await new Promise((r) => setTimeout(r, 400));
    return sendHtml(res, 401, pages.loginPage({ next: target, error: "Wrong password." }));
  }
  limiter.reset(ip);
  redirect(res, target, { "set-cookie": auth.sessionCookie(auth.mintSession(SESSION_KEY), req) });
}

async function handleSetupStatus(res) {
  const envNames = [...setup.PROVIDERS.map((p) => p.env), ...setup.CHANNEL_FIELDS.map((f) => f.env)];
  const dash = await dashboardStatus();
  const s = dash.status || {};
  sendJson(res, 200, {
    setup: readSetupState(),
    providers: setup.PROVIDERS,
    channelFields: setup.CHANNEL_FIELDS.map(({ field, env, secret }) => ({ field, env, secret: Boolean(secret) })),
    keysPresent: configuredKeyNames(envNames),
    dashboard: { reachable: dash.reachable, process: dashboard.status() },
    gateway: {
      running: s.gateway_running ?? null,
      state: s.gateway_state ?? null,
      platforms: s.gateway_platforms ?? null,
      exitReason: s.gateway_exit_reason ?? null,
      process: gateway.status(),
    },
    hermesVersion: s.version ?? null,
  });
}

async function handleSetupSave(req, res) {
  if (setupBusy) return sendJson(res, 409, { ok: false, error: "Setup is already running." });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { ok: false, error: "Invalid JSON body." });
  }

  let plan;
  try {
    plan = setup.planSetup(body);
  } catch (err) {
    if (err instanceof setup.SetupError) return sendJson(res, 400, { ok: false, error: err.message });
    throw err;
  }

  setupBusy = true;
  const logLines = [];
  try {
    for (const [key, value] of plan.commands) {
      const shown = plan.secrets.includes(value) ? "********" : value;
      logLines.push(`$ hermes config set ${key} ${shown}`);
      const r = await runHermes(["config", "set", key, value], plan.secrets);
      if (r.output) logLines.push(r.output);
      if (r.code !== 0) {
        logLines.push(`(exit ${r.code})`);
        return sendJson(res, 500, { ok: false, error: `Saving ${key} failed.`, log: logLines.join("\n") });
      }
    }

    const prev = readSetupState() || {};
    writeSetupState({
      configuredAt: new Date().toISOString(),
      provider: plan.summary.provider ?? prev.provider ?? null,
      model: plan.summary.provider ? plan.summary.model : (prev.model ?? null),
      channels: [...new Set([...(prev.channels || []), ...plan.summary.channels])],
    });

    logLines.push("Restarting the gateway with the new settings…");
    await gateway.restart();
    const restartOk = gateway.status().running;
    logLines.push(restartOk ? `Gateway started (pid ${gateway.status().pid}).` : "Gateway failed to start; see Logs below.");
    log(`setup saved (provider=${plan.summary.provider ?? "unchanged"}, gateway ${restartOk ? "restarted" : "not running"})`);
    sendJson(res, 200, { ok: true, restartOk, log: logLines.join("\n") });
  } finally {
    setupBusy = false;
  }
}

async function handleGatewayRestart(res) {
  await gateway.restart();
  const st = gateway.status();
  sendJson(res, st.running ? 200 : 500, {
    ok: st.running,
    log: st.running ? `Gateway restarted (pid ${st.pid}).` : "Gateway failed to start; see Logs.",
  });
}

function handleLogs(res, url) {
  const which = url.searchParams.get("process");
  const n = Math.min(Number.parseInt(url.searchParams.get("lines") || "200", 10) || 200, 400);
  const pick = which === "dashboard" ? dashboard.logs : which === "gateway" ? gateway.logs : [...gateway.logs, ...dashboard.logs];
  sendJson(res, 200, { lines: pick.slice(-n) });
}

async function handle(req, res) {
  const url = new URL(req.url || "/", "http://wrapper.local");
  const p = url.pathname;

  if (p === "/healthz") return handleHealthz(res);

  if (!SETUP_PASSWORD) return sendHtml(res, 503, pages.noPasswordPage());

  if (p === "/login") return handleLogin(req, res, url);
  if (p === "/logout") {
    if (req.method !== "POST") return send(res, 405, "Method not allowed");
    if (!auth.originAllowed(req)) return send(res, 403, "Forbidden");
    return redirect(res, "/login", { "set-cookie": auth.clearedCookie(req) });
  }

  if (!isAuthed(req)) {
    if ((req.method === "GET" || req.method === "HEAD") && wantsHtml(req)) {
      return redirect(res, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
    }
    return sendJson(res, 401, { error: "login required" });
  }

  const safeMethod = req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";
  if (!safeMethod && !auth.originAllowed(req)) return sendJson(res, 403, { error: "cross-origin request refused" });

  if (p === "/setup" || p === "/setup/") return sendHtml(res, 200, pages.setupPage());
  if (p === "/setup/app.js") {
    return send(res, 200, pages.setupAppJs(), { "content-type": "application/javascript; charset=utf-8" });
  }
  if (p === "/setup/api/status" && req.method === "GET") return handleSetupStatus(res);
  if (p === "/setup/api/save" && req.method === "POST") return handleSetupSave(req, res);
  if (p === "/setup/api/gateway/restart" && req.method === "POST") return handleGatewayRestart(res);
  if (p === "/setup/api/logs" && req.method === "GET") return handleLogs(res, url);
  if (p === "/setup/api/skip" && req.method === "POST") {
    if (!readSetupState()) writeSetupState({ configuredAt: new Date().toISOString(), provider: null, model: null, channels: [], skipped: true });
    return sendJson(res, 200, { ok: true });
  }
  if (p.startsWith("/setup/")) return sendJson(res, 404, { error: "not found" });

  // Until setup has run once, send the landing page to the wizard. Every
  // other dashboard path still works (e.g. OAuth logins on the Models page).
  if (p === "/" && req.method === "GET" && !readSetupState()) return redirect(res, "/setup");

  return proxyHttp(req, res);
}

// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error("[wrapper] request failed:", err);
    if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
    else res.destroy();
  });
});

// Long-lived streams (SSE, chat) must not be cut by Node's default timeouts.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;
server.on("upgrade", proxyUpgrade);

if (require.main === module) {
  server.listen(PORT, "0.0.0.0", () => {
    log(`listening on :${PORT}, proxying to the Hermes dashboard at ${DASH_AUTHORITY}`);
    log(`HERMES_HOME=${HERMES_HOME}, setup ${readSetupState() ? "complete" : "not run yet (open /setup)"}`);
    if (!SETUP_PASSWORD) log("WARNING: SETUP_PASSWORD is not set. Everything except /healthz returns 503.");
    if (!process.env.SETUP_SESSION_SECRET) log("note: SETUP_SESSION_SECRET is not set; login sessions are derived from SETUP_PASSWORD alone.");
  });

  if (SUPERVISE) {
    clearStaleGatewayFiles();
    dashboard.start();
    gateway.start();
  } else {
    log("NF_SUPERVISE=0: not starting the Hermes dashboard or gateway");
  }

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${signal} received; stopping Hermes`);
    server.close();
    const hardExit = setTimeout(() => process.exit(0), 25_000);
    hardExit.unref();
    await Promise.all([gateway.stop(20_000), dashboard.stop(10_000)]);
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

module.exports = { server, upstreamHeaders, downstreamHeaders, configuredKeyNames, childEnv };
