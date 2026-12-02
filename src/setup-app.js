// Browser-side logic for /setup. Plain ES2017, no build step.
(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var state = { providers: [], keysPresent: {} };
  var SKIP = "";

  function api(path, body) {
    var opts = { method: body ? "POST" : "GET", headers: {}, credentials: "same-origin" };
    if (body) {
      opts.headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (r) {
      if (r.status === 401) { location.href = "/login?next=/setup"; throw new Error("login required"); }
      return r.json().then(function (j) { j.httpStatus = r.status; return j; });
    });
  }

  function text(el, value, cls) {
    el.textContent = value;
    el.className = cls || "";
  }

  function renderStatus(s) {
    var el = $("status");
    el.textContent = "";
    var lines = [];
    var g = s.gateway || {};
    var gp = g.process || {};
    var dp = (s.dashboard && s.dashboard.process) || {};
    if (gp.fatal) lines.push(["Gateway stopped: " + gp.fatal, "err"]);
    else if (gp.running) lines.push(["Gateway running" + (g.state ? " (" + g.state + ")" : "") + (gp.restarts ? ", " + gp.restarts + " restart(s)" : ""), "ok"]);
    else lines.push(["Gateway not running" + (gp.lastExit ? " (last exit " + (gp.lastExit.signal || gp.lastExit.code) + "), restarting…" : ""), "warn"]);
    if (dp.fatal) lines.push(["Dashboard stopped: " + dp.fatal, "err"]);
    else if (!s.dashboard.reachable) lines.push(["Dashboard starting…", "warn"]);
    if (s.hermesVersion) lines.push(["Hermes " + s.hermesVersion, "muted"]);
    if (s.setup) {
      var parts = [];
      if (s.setup.provider) parts.push("provider " + s.setup.provider + (s.setup.model ? " / " + s.setup.model : ""));
      if (s.setup.channels && s.setup.channels.length) parts.push("channels: " + s.setup.channels.join(", "));
      lines.push(["Setup saved " + new Date(s.setup.configuredAt).toLocaleString() + (parts.length ? ": " + parts.join("; ") : ""), "muted"]);
    } else {
      lines.push(["Setup has not been run yet.", "warn"]);
    }
    lines.forEach(function (l) {
      var d = document.createElement("div");
      text(d, l[0], l[1]);
      el.appendChild(d);
    });
  }

  function renderProviders(s) {
    var sel = $("provider");
    sel.textContent = "";
    var skip = document.createElement("option");
    skip.value = SKIP;
    skip.textContent = "Skip (keep current / configure in dashboard)";
    sel.appendChild(skip);
    s.providers.forEach(function (p) {
      var o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.label;
      sel.appendChild(o);
    });
    var current = s.setup && s.setup.provider;
    sel.value = current && s.providers.some(function (p) { return p.id === current; }) ? current : "openrouter";
    if (s.setup && s.setup.model && sel.value === current) $("model").value = s.setup.model;
    onProviderChange();
  }

  function onProviderChange() {
    var id = $("provider").value;
    var p = state.providers.filter(function (x) { return x.id === id; })[0];
    $("provider-fields").hidden = !p;
    if (!p) return;
    $("model").placeholder = p.model ? "e.g. " + p.model : "model id";
    $("model-req").textContent = p.modelOptional ? "(optional: blank keeps Hermes's default)" : "(required)";
    var has = state.keysPresent[p.env];
    $("apiKey").placeholder = has ? "Already set. Leave blank to keep." : p.env;
    $("apiKey-state").textContent = has ? "(" + p.env + " is set)" : "(" + p.env + ")";
  }

  function renderKeyStates() {
    var nodes = document.querySelectorAll("[data-state]");
    for (var i = 0; i < nodes.length; i++) {
      var env = nodes[i].getAttribute("data-state");
      nodes[i].textContent = state.keysPresent[env] ? "(set)" : "";
    }
  }

  function load() {
    return api("/setup/api/status").then(function (s) {
      state.providers = s.providers || [];
      state.keysPresent = s.keysPresent || {};
      renderStatus(s);
      return s;
    });
  }

  function showLog(log) {
    var pre = $("log");
    pre.hidden = !log;
    pre.textContent = log || "";
  }

  function collect() {
    var body = { provider: $("provider").value };
    if (body.provider) {
      body.apiKey = $("apiKey").value;
      body.model = $("model").value;
    }
    ["telegramBotToken", "telegramAllowedUsers", "discordBotToken", "discordAllowedUsers",
      "slackBotToken", "slackAppToken", "slackAllowedUsers"].forEach(function (f) { body[f] = $(f).value; });
    return body;
  }

  $("provider").addEventListener("change", onProviderChange);

  $("setup-form").addEventListener("submit", function (e) {
    e.preventDefault();
    var btn = $("save");
    btn.disabled = true;
    text($("result"), "Saving… (restarting the gateway can take ~30s)", "muted");
    showLog("");
    api("/setup/api/save", collect())
      .then(function (r) {
        if (r.ok) {
          text($("result"), r.restartOk ? "Saved. The gateway is restarting with your settings." : "Saved, but the gateway restart failed. See the log.", r.restartOk ? "ok" : "warn");
          ["apiKey", "telegramBotToken", "discordBotToken", "slackBotToken", "slackAppToken"].forEach(function (f) { $(f).value = ""; });
        } else {
          text($("result"), r.error || "Save failed.", "err");
        }
        showLog(r.log);
        return load().then(function () { onProviderChange(); renderKeyStates(); });
      })
      .catch(function (err) { text($("result"), String(err), "err"); })
      .then(function () { btn.disabled = false; });
  });

  $("skip").addEventListener("click", function () {
    api("/setup/api/skip", {}).then(function () { location.href = "/"; });
  });

  $("restart").addEventListener("click", function () {
    var btn = $("restart");
    btn.disabled = true;
    text($("result"), "Restarting gateway…", "muted");
    api("/setup/api/gateway/restart", {})
      .then(function (r) {
        text($("result"), r.ok ? "Gateway restart requested." : "Restart failed.", r.ok ? "ok" : "err");
        showLog(r.log);
        setTimeout(load, 3000);
      })
      .catch(function (err) { text($("result"), String(err), "err"); })
      .then(function () { btn.disabled = false; });
  });

  function loadLogs() {
    var which = $("logs-process").value;
    return api("/setup/api/logs?lines=300" + (which ? "&process=" + which : "")).then(function (r) {
      var pre = $("logs");
      var atBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 8;
      pre.textContent = (r.lines || []).join("\n") || "(no output yet)";
      if (atBottom) pre.scrollTop = pre.scrollHeight;
    });
  }
  $("logs-process").addEventListener("change", function () { loadLogs().catch(function () {}); });
  $("logs-refresh").addEventListener("click", function () { loadLogs().catch(function () {}); });

  load().then(function (s) {
    renderProviders(s);
    renderKeyStates();
  }).catch(function (err) { text($("status"), String(err), "err"); });
  loadLogs().catch(function () {});
  setInterval(function () { load().catch(function () {}); }, 15000);
  setInterval(function () { if (!$("logs-details").open) return; loadLogs().catch(function () {}); }, 5000);
})();
