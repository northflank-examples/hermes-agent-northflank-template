"use strict";

// End-to-end: run the real wrapper process against a fake Hermes dashboard
// (which enforces the same loopback Host rule as the real one) and a fake
// `hermes` binary that records its arguments.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const PASSWORD = "correct horse";
let dash, dashPort, wrapperPort, wrapper, home, argsLog;
const seen = { http: [], ws: [] };

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function request(method, p, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: wrapperPort, method, path: p, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function upgrade(headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: wrapperPort,
      path: "/api/pty?token=abc",
      headers: { connection: "Upgrade", upgrade: "websocket", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", "sec-websocket-version": "13", ...headers },
    });
    req.on("upgrade", (res, socket) => {
      socket.write("ping");
      socket.once("data", (d) => {
        socket.destroy();
        resolve({ status: res.statusCode, echo: d.toString() });
      });
    });
    req.on("response", (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on("error", (err) => (err.code === "ECONNRESET" ? resolve({ status: "reset" }) : reject(err)));
    req.end();
  });
}

test.before(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nf-hermes-"));
  argsLog = path.join(home, "hermes-args.log");
  const fakeHermes = path.join(home, "fake-hermes.js");
  fs.writeFileSync(
    fakeHermes,
    [
      `#!${process.execPath}`,
      `const args = process.argv.slice(2);`,
      `require("fs").appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify({ args, sawPassword: "SETUP_PASSWORD" in process.env, home: process.env.HOME }) + "\\n");`,
      `if (args[0] === "dashboard" || (args[0] === "gateway" && args[1] === "run")) {`,
      `  console.log("fake " + args[0] + " up");`,
      `  setInterval(() => {}, 1000);`,
      `  process.on("SIGTERM", () => process.exit(0));`,
      `} else {`,
      `  console.log("ok " + args.join(" "));`,
      `}`,
    ].join("\n") + "\n",
    { mode: 0o755 },
  );

  // Stale runtime files from a "previous container" must be cleared at boot.
  fs.writeFileSync(path.join(home, "gateway.pid"), "12345");
  fs.writeFileSync(path.join(home, "gateway.sock"), "");

  dashPort = await freePort();
  wrapperPort = await freePort();
  const loopback = `127.0.0.1:${dashPort}`;

  dash = http.createServer((req, res) => {
    seen.http.push({ method: req.method, url: req.url, headers: req.headers });
    if (req.headers.host !== loopback) {
      res.writeHead(400);
      return res.end("Invalid host header");
    }
    if (req.url === "/api/status") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ version: "0.0.test", gateway_running: true, gateway_state: "running" }));
    }
    if (req.url === "/redir") {
      res.writeHead(302, { location: `http://${loopback}/chat` });
      return res.end();
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": ["a=1", "b=2"] });
      res.end(`dashboard ${req.method} ${req.url} ${body}`);
    });
  });
  dash.on("upgrade", (req, socket) => {
    seen.ws.push({ url: req.url, headers: req.headers });
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    socket.on("data", (d) => socket.write(`echo:${d}`));
  });
  await new Promise((r) => dash.listen(dashPort, "127.0.0.1", r));

  wrapper = spawn(process.execPath, [path.join(__dirname, "..", "src", "server.js")], {
    env: {
      ...process.env,
      PORT: String(wrapperPort),
      HERMES_DASHBOARD_PORT: String(dashPort),
      HERMES_HOME: home,
      HERMES_BIN: fakeHermes,
      SETUP_PASSWORD: PASSWORD,
      SETUP_SESSION_SECRET: "test-secret",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  wrapper.stdout.on("data", (d) => (output += d));
  wrapper.stderr.on("data", (d) => (output += d));
  for (let i = 0; i < 50; i++) {
    try {
      const r = await request("GET", "/healthz");
      if (r.status === 200) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`wrapper did not start:\n${output}`);
});

test.after(() => {
  wrapper?.kill();
  dash?.close();
  fs.rmSync(home, { recursive: true, force: true });
});

let cookie = "";
const readCalls = () => {
  try {
    return fs.readFileSync(argsLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
// Child processes log their arguments asynchronously after spawn; poll for it.
async function waitFor(predicate, timeoutMs = 5000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}
const gatewayRuns = () => readCalls().filter((c) => c.args[0] === "gateway").length;

test("boot clears stale gateway files and starts dashboard + gateway without wrapper secrets", async () => {
  await waitFor(() => readCalls().filter((c) => ["dashboard", "gateway"].includes(c.args[0])).length >= 2);
  assert.equal(fs.existsSync(path.join(home, "gateway.pid")), false);
  assert.equal(fs.existsSync(path.join(home, "gateway.sock")), false);
  const calls = readCalls();
  const dash = calls.find((c) => c.args[0] === "dashboard");
  const gw = calls.find((c) => c.args[0] === "gateway");
  assert.deepEqual(dash.args, ["dashboard", "--host", "127.0.0.1", "--port", String(dashPort), "--no-open"]);
  assert.deepEqual(gw.args, ["gateway", "run", "--replace", "--external-supervisor"]);
  assert.equal(dash.sawPassword, false);
  assert.equal(gw.sawPassword, false);
  assert.equal(gw.home, home);
});
const ORIGIN = () => `http://127.0.0.1:${wrapperPort}`;

test("healthz is public and reports dashboard + gateway", async () => {
  const r = await request("GET", "/healthz");
  const j = JSON.parse(r.body);
  assert.equal(j.ok, true);
  assert.equal(j.configured, false);
  assert.equal(j.dashboard.reachable, true);
  assert.equal(j.gateway.running, true);
  assert.equal(typeof j.gateway.process.restarts, "number");
  assert.equal(j.hermesVersion, "0.0.test");
});

test("unauthenticated requests go to /login (HTML) or get 401 (API)", async () => {
  const html = await request("GET", "/chat", { headers: { accept: "text/html" } });
  assert.equal(html.status, 303);
  assert.equal(html.headers.location, "/login?next=%2Fchat");
  const api = await request("GET", "/api/sessions");
  assert.equal(api.status, 401);
  assert.equal(seen.http.filter((r) => r.url === "/api/sessions").length, 0, "must not reach the dashboard");
});

test("login rejects wrong password and cross-origin posts, accepts the right one", async () => {
  const form = (pw) => `password=${encodeURIComponent(pw)}&next=%2F`;
  const type = { "content-type": "application/x-www-form-urlencoded" };
  const wrong = await request("POST", "/login", { headers: type, body: form("nope") });
  assert.equal(wrong.status, 401);
  const csrf = await request("POST", "/login", { headers: { ...type, origin: "https://evil.example" }, body: form(PASSWORD) });
  assert.equal(csrf.status, 403);
  const ok = await request("POST", "/login", { headers: { ...type, origin: ORIGIN() }, body: form(PASSWORD) });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, "/");
  cookie = ok.headers["set-cookie"][0].split(";")[0];
  assert.match(cookie, /^nf_hermes_session=v1\./);
});

// Order of the sign-in buttons: the first one is what Enter submits.
const loginChoices = async () => {
  const body = (await request("GET", "/login")).body;
  return [...body.matchAll(/name="next" value="([^"]+)"/g)].map((m) => m[1]);
};

test("setup is optional: / goes to the dashboard, and the setup page links back to it", async () => {
  assert.deepEqual(await loginChoices(), ["/setup", "/"], "Quick setup is the default before setup has run");
  const home = await request("GET", "/", { headers: { cookie, accept: "text/html" } });
  assert.equal(home.status, 200);
  assert.match(home.body, /^dashboard GET \/ /);
  const page = await request("GET", "/setup", { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(page.body, /Quick setup/);
  assert.match(page.body, /href="\/" class="button">Open dashboard/);
  const js = await request("GET", "/setup/app.js", { headers: { cookie } });
  assert.equal(js.status, 200);
});

test("a specific destination keeps a single sign-in button", async () => {
  const body = (await request("GET", "/login?next=%2Fchat")).body;
  assert.match(body, /<input type="hidden" name="next" value="\/chat">/);
  assert.equal((body.match(/type="submit"/g) || []).length, 1);
});

test("setup save refuses cross-origin requests", async () => {
  const r = await request("POST", "/setup/api/save", {
    headers: { cookie, origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ provider: "openrouter", apiKey: "sk-or-x" }),
  });
  assert.equal(r.status, 403);
});

test("setup save runs hermes config set + gateway restart and redacts secrets", async () => {
  const r = await request("POST", "/setup/api/save", {
    headers: { cookie, origin: ORIGIN(), "content-type": "application/json" },
    body: JSON.stringify({ provider: "openrouter", apiKey: "sk-or-secret-123", model: "", telegramBotToken: "123:AAsecret" }),
  });
  const j = JSON.parse(r.body);
  assert.equal(r.status, 200, r.body);
  assert.equal(j.ok, true);
  assert.equal(j.restartOk, true);
  assert.doesNotMatch(j.log, /sk-or-secret-123|123:AAsecret/);

  const calls = readCalls();
  assert.deepEqual(
    calls.filter((c) => c.args[0] === "config").map((c) => c.args),
    [
      ["config", "set", "OPENROUTER_API_KEY", "sk-or-secret-123"],
      ["config", "set", "model.provider", "openrouter"],
      ["config", "set", "TELEGRAM_BOT_TOKEN", "123:AAsecret"],
    ],
  );
  // Started once at boot, then relaunched by the save.
  assert.ok(await waitFor(() => gatewayRuns() === 2), `gateway runs: ${gatewayRuns()}`);
  const state = JSON.parse(fs.readFileSync(path.join(home, ".northflank", "setup.json"), "utf8"));
  assert.equal(state.provider, "openrouter");
  assert.deepEqual(state.channels, ["telegram"]);
  assert.deepEqual(await loginChoices(), ["/", "/setup"], "Open dashboard is the default once setup has run");
});

test("setup status reports which keys are present, never their values", async () => {
  fs.writeFileSync(path.join(home, ".env"), "OPENROUTER_API_KEY=sk-or-secret-123\nDISCORD_BOT_TOKEN=\n");
  const r = await request("GET", "/setup/api/status", { headers: { cookie } });
  const j = JSON.parse(r.body);
  assert.equal(j.keysPresent.OPENROUTER_API_KEY, true);
  assert.equal(j.keysPresent.DISCORD_BOT_TOKEN, false);
  assert.doesNotMatch(r.body, /sk-or-secret-123/);
});

test("requests are proxied with loopback Host/Origin and without wrapper or forwarded headers", async () => {
  const r = await request("POST", "/api/echo?x=1", {
    headers: {
      cookie: `${cookie}; theirs=1`,
      origin: ORIGIN(),
      "x-forwarded-proto": "https",
      "x-forwarded-for": "1.2.3.4",
      "content-type": "text/plain",
    },
    body: "hello",
  });
  assert.equal(r.status, 200);
  assert.equal(r.body, "dashboard POST /api/echo?x=1 hello");
  assert.deepEqual(r.headers["set-cookie"], ["a=1", "b=2"]);
  const up = seen.http.at(-1).headers;
  assert.equal(up.host, `127.0.0.1:${dashPort}`);
  assert.equal(up.origin, `http://127.0.0.1:${dashPort}`);
  assert.equal(up.cookie, "theirs=1");
  assert.equal(up["x-forwarded-proto"], undefined);
  assert.equal(up["x-forwarded-for"], undefined);
});

test("loopback Location headers are rewritten to relative paths", async () => {
  const r = await request("GET", "/redir", { headers: { cookie } });
  assert.equal(r.status, 302);
  assert.equal(r.headers.location, "/chat");
});

test("WebSocket upgrades: refused without login or cross-origin, proxied otherwise", async () => {
  assert.equal((await upgrade({ origin: ORIGIN() })).status, 401);
  assert.equal((await upgrade({ cookie, origin: "https://evil.example" })).status, 403);
  const ok = await upgrade({ cookie, origin: ORIGIN() });
  assert.equal(ok.status, 101);
  assert.equal(ok.echo, "echo:ping");
  const up = seen.ws.at(-1);
  assert.equal(up.url, "/api/pty?token=abc");
  assert.equal(up.headers.host, `127.0.0.1:${dashPort}`);
  assert.equal(up.headers.origin, `http://127.0.0.1:${dashPort}`);
  assert.equal(up.headers.cookie, undefined);
});

test("gateway restart endpoint relaunches the gateway; logs endpoint returns its output", async () => {
  const before = gatewayRuns();
  const r = await request("POST", "/setup/api/gateway/restart", { headers: { cookie, origin: ORIGIN() } });
  assert.equal(r.status, 200, r.body);
  assert.ok(await waitFor(() => gatewayRuns() === before + 1), `gateway runs: ${gatewayRuns()}`);
  await waitFor(() => false, 300);
  const logs = JSON.parse((await request("GET", "/setup/api/logs?process=gateway", { headers: { cookie } })).body);
  assert.ok(logs.lines.some((l) => l.includes("[gateway] fake gateway up")));
});

test("logout clears the session cookie", async () => {
  const r = await request("POST", "/logout", { headers: { cookie, origin: ORIGIN() } });
  assert.equal(r.status, 303);
  assert.match(r.headers["set-cookie"][0], /Max-Age=0/);
});
