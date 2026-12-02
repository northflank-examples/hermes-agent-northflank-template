"use strict";

const fs = require("node:fs");
const path = require("node:path");

const escapeHtml = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const CSS = `
:root{--bg:#f6f7f9;--card:#fff;--fg:#14161a;--muted:#5d6470;--line:#e2e5ea;--accent:#5b4bd6;--accent-fg:#fff;--ok:#16794a;--warn:#a15c00;--err:#b42318;--code:#f0f1f4}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--card:#171a20;--fg:#e8eaee;--muted:#9aa1ad;--line:#2a2f38;--accent:#8b7cf6;--accent-fg:#0f1115;--ok:#4ade80;--warn:#fbbf24;--err:#f87171;--code:#11141a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:760px;margin:0 auto;padding:32px 16px 64px}
h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:0 0 12px}
p.lead{color:var(--muted);margin:0 0 24px}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:0 0 16px}
label{display:block;font-weight:600;margin:14px 0 6px}
label small{font-weight:400;color:var(--muted)}
input,select{width:100%;padding:9px 11px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
input:focus,select:focus{outline:2px solid var(--accent);outline-offset:1px}
button{font:inherit;font-weight:600;border:0;border-radius:8px;padding:10px 16px;cursor:pointer;background:var(--accent);color:var(--accent-fg)}
button.secondary{background:transparent;color:var(--fg);border:1px solid var(--line)}
button:disabled{opacity:.6;cursor:default}
.row{display:flex;gap:12px;flex-wrap:wrap;align-items:center}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
@media (max-width:600px){.grid{grid-template-columns:1fr}}
.muted{color:var(--muted)}.ok{color:var(--ok)}.warn{color:var(--warn)}.err{color:var(--err)}
.hint{font-size:13px;color:var(--muted);margin-top:4px}
pre{background:var(--code);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font-size:13px;white-space:pre-wrap;word-break:break-word;max-height:320px}
a{color:var(--accent)}
details summary{cursor:pointer;font-weight:600}
.nav{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin:0 0 24px}
a.button{display:inline-block;font-weight:600;border-radius:8px;padding:10px 16px;text-decoration:none;background:var(--accent);color:var(--accent-fg)}
.nav a.button{background:transparent;color:var(--accent);border:1px solid var(--line)}
.badge{display:inline-block;font-size:12px;padding:1px 8px;border-radius:999px;border:1px solid var(--line);color:var(--muted)}
`;

function layout(title, body, { script } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${CSS}</style>
</head>
<body>
<main>
${body}
</main>
${script ? `<script src="${script}"></script>` : ""}
</body>
</html>`;
}

function loginPage({ next = "/", error = "", configured = false } = {}) {
  // Without a specific destination, the sign-in buttons double as the choice
  // between the optional setup page and the dashboard. The first button is the
  // one Enter submits.
  const dashboard = `<button type="submit" name="next" value="/"${configured ? "" : ' class="secondary"'}>Open dashboard</button>`;
  const setup = `<button type="submit" name="next" value="/setup"${configured ? ' class="secondary"' : ""}>Quick setup</button>`;
  const actions =
    next === "/"
      ? `<div class="row">${configured ? dashboard + setup : setup + dashboard}</div>
  <p class="hint">Quick setup is optional: pick a model provider and chat app in one step. Everything can also be done in the dashboard.</p>`
      : `<input type="hidden" name="next" value="${escapeHtml(next)}"><div class="row"><button type="submit">Sign in</button></div>`;
  return layout(
    "Hermes Agent: sign in",
    `<h1>Hermes Agent</h1>
<p class="lead">Enter the <code>SETUP_PASSWORD</code> from your Northflank secret group.</p>
<form class="card" method="post" action="/login">
  ${error ? `<p class="err" role="alert">${escapeHtml(error)}</p>` : ""}
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" autofocus required>
  <div style="margin-top:16px">${actions}</div>
</form>`,
  );
}

function setupPage() {
  return layout(
    "Hermes Agent: setup",
    `<nav class="nav">
  <strong>Hermes Agent</strong>
  <div class="row">
    <a href="/" class="button">Open dashboard →</a>
    <form method="post" action="/logout"><button class="secondary" type="submit">Sign out</button></form>
  </div>
</nav>

<h1>Quick setup <span class="badge">optional</span></h1>
<p class="lead">Connect a model provider and, if you like, a chat app. Prefer to do it yourself?
<a href="/">Go straight to the dashboard</a>: its Models, Keys and Channels pages cover everything here and more.</p>

<form id="setup-form" autocomplete="off">
<section class="card" aria-labelledby="provider-h">
  <h2 id="provider-h">1. Model provider</h2>
  <label for="provider">Provider</label>
  <select id="provider" name="provider"></select>
  <div id="provider-fields">
    <label for="apiKey">API key <small id="apiKey-state"></small></label>
    <input id="apiKey" name="apiKey" type="password" spellcheck="false">
    <label for="model">Model <small id="model-req"></small></label>
    <input id="model" name="model" type="text" spellcheck="false">
    <div class="hint">The model id as your provider names it. You can change it any time on the dashboard's <a href="/models">Models</a> page.</div>
  </div>
  <p class="hint">Nous Portal, ChatGPT/Codex, Bedrock, Azure or a custom endpoint? Set those up on the dashboard's <a href="/models">Models</a> page.</p>
</section>

<section class="card" aria-labelledby="channels-h">
  <h2 id="channels-h">2. Chat app <span class="badge">optional</span></h2>
  <p class="muted" style="margin-top:0">Leave a field blank to keep its current value. People not on an allowlist get a pairing code you approve on the
  dashboard's <a href="/pairing">Pairing</a> page. Other apps (WhatsApp, Signal, Email, Matrix, …) are on <a href="/channels">Channels</a>.</p>
  <details><summary>Telegram</summary>
    <div class="grid">
      <div><label for="telegramBotToken">Bot token <small data-state="TELEGRAM_BOT_TOKEN"></small></label><input id="telegramBotToken" type="password" spellcheck="false" placeholder="123456789:AA…"></div>
      <div><label for="telegramAllowedUsers">Allowed user IDs</label><input id="telegramAllowedUsers" type="text" spellcheck="false" placeholder="12345678,87654321"></div>
    </div>
  </details>
  <details style="margin-top:12px"><summary>Discord</summary>
    <div class="grid">
      <div><label for="discordBotToken">Bot token <small data-state="DISCORD_BOT_TOKEN"></small></label><input id="discordBotToken" type="password" spellcheck="false"></div>
      <div><label for="discordAllowedUsers">Allowed user IDs</label><input id="discordAllowedUsers" type="text" spellcheck="false"></div>
    </div>
  </details>
  <details style="margin-top:12px"><summary>Slack</summary>
    <div class="grid">
      <div><label for="slackBotToken">Bot token <small data-state="SLACK_BOT_TOKEN"></small></label><input id="slackBotToken" type="password" spellcheck="false" placeholder="xoxb-…"></div>
      <div><label for="slackAppToken">App token <small data-state="SLACK_APP_TOKEN"></small></label><input id="slackAppToken" type="password" spellcheck="false" placeholder="xapp-…"></div>
      <div><label for="slackAllowedUsers">Allowed user IDs</label><input id="slackAllowedUsers" type="text" spellcheck="false"></div>
    </div>
  </details>
</section>

<section class="card">
  <div class="row">
    <button id="save" type="submit">Save &amp; start</button>
    <a id="done" href="/" class="button" hidden>Open dashboard →</a>
  </div>
  <p id="result" role="status" style="margin-bottom:0"></p>
  <pre id="log" hidden></pre>
</section>
</form>

<section class="card">
  <details id="logs-details"><summary>Status &amp; logs</summary>
    <div id="status" class="muted" style="margin-top:12px">Loading…</div>
    <div class="row" style="margin-top:12px">
      <button class="secondary" id="restart" type="button">Restart gateway</button>
      <select id="logs-process" style="width:auto">
        <option value="">Gateway + dashboard logs</option>
        <option value="gateway">Gateway logs</option>
        <option value="dashboard">Dashboard logs</option>
      </select>
      <button id="logs-refresh" class="secondary" type="button">Refresh</button>
    </div>
    <pre id="logs" style="margin-top:12px">Loading…</pre>
  </details>
</section>`,
    { script: "/setup/app.js" },
  );
}

function startingPage() {
  return layout(
    "Hermes Agent: starting",
    `<h1>Hermes is starting…</h1>
<p class="lead">The dashboard isn't answering yet. This page retries automatically.</p>
<p class="muted">Still stuck after a couple of minutes? Check the service logs in Northflank, or the logs on <a href="/setup">Quick setup</a>.</p>
<script>setTimeout(function(){location.reload()},3000)</script>`,
  );
}

function noPasswordPage() {
  return layout(
    "Hermes Agent: SETUP_PASSWORD missing",
    `<h1>SETUP_PASSWORD is not set</h1>
<p class="lead">Add a <code>SETUP_PASSWORD</code> environment variable (or secret group entry) to this Northflank service and restart it.
The dashboard stays locked until then.</p>`,
  );
}

let appJsCache = null;
function setupAppJs() {
  if (appJsCache === null) appJsCache = fs.readFileSync(path.join(__dirname, "setup-app.js"), "utf8");
  return appJsCache;
}

module.exports = { loginPage, setupPage, startingPage, noPasswordPage, setupAppJs };
