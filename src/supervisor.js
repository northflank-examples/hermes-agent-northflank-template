"use strict";

// Keeps a child process running with exponential backoff, prefixes its output
// into our stdout, and keeps recent lines for /setup. Needed because
// Northflank's env-injector is PID 1, so the image's s6-overlay can't run.

const { spawn } = require("node:child_process");

const MAX_LOG_LINES = 400;
const MAX_BACKOFF_MS = 30_000;
const STABLE_AFTER_MS = 60_000; // uptime after which backoff resets

class Supervised {
  constructor(opts) {
    this.name = opts.name;
    this.command = opts.command;
    this.args = opts.args;
    this.env = opts.env;
    this.cwd = opts.cwd;
    this.fatalExitCodes = new Set(opts.fatalExitCodes || []);
    this.minBackoffMs = opts.minBackoffMs ?? 1000;
    this.output = opts.output || ((line) => process.stdout.write(`${line}\n`));

    this.proc = null;
    this.wanted = false;
    this.backoffMs = this.minBackoffMs;
    this.restartTimer = null;
    this.startedAt = null;
    this.restarts = 0;
    this.lastExit = null;
    this.fatal = null;
    this.logs = [];
    this.exitWaiters = [];
  }

  log(line) {
    const stamped = `[${this.name}] ${line}`;
    this.logs.push(stamped);
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    this.output(stamped);
  }

  pipe(stream) {
    let buf = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, "");
        buf = buf.slice(idx + 1);
        if (line.trim()) this.log(line);
      }
      if (buf.length > 16 * 1024) {
        this.log(buf);
        buf = "";
      }
    });
    stream.on("end", () => {
      if (buf.trim()) this.log(buf);
    });
  }

  start() {
    this.wanted = true;
    this.fatal = null;
    if (this.proc || this.restartTimer) return;
    this.spawnNow();
  }

  spawnNow() {
    this.restartTimer = null;
    if (!this.wanted) return;
    const child = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, stdio: ["ignore", "pipe", "pipe"] });
    this.proc = child;
    this.startedAt = Date.now();
    this.log(`started (pid ${child.pid}): ${this.command} ${this.args.join(" ")}`);
    this.pipe(child.stdout);
    this.pipe(child.stderr);
    child.on("error", (err) => {
      this.log(`process error: ${err.message}`);
      // A failed spawn (e.g. ENOENT) may never emit "exit".
      if (child.pid === undefined) this.onExit(child, null, null);
    });
    child.on("exit", (code, signal) => this.onExit(child, code, signal));
  }

  onExit(child, code, signal) {
    if (this.proc !== child) return;
    const uptime = Date.now() - (this.startedAt || Date.now());
    this.proc = null;
    this.startedAt = null;
    this.lastExit = { code, signal };
    this.log(`exited (${signal ? `signal ${signal}` : `code ${code}`}) after ${Math.round(uptime / 1000)}s`);
    const waiters = this.exitWaiters.splice(0);
    waiters.forEach((resolve) => resolve());

    if (!this.wanted) return;
    if (code !== null && this.fatalExitCodes.has(code)) {
      this.fatal = `exit code ${code} (configuration error, not restarting; see the log above)`;
      this.wanted = false;
      this.log(`NOT restarting: ${this.fatal}`);
      return;
    }
    if (uptime >= STABLE_AFTER_MS) this.backoffMs = this.minBackoffMs;
    this.scheduleRestart();
  }

  scheduleRestart() {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MAX_BACKOFF_MS);
    this.restarts += 1;
    this.log(`restarting in ${Math.round(delay / 1000)}s`);
    this.restartTimer = setTimeout(() => this.spawnNow(), delay);
    this.restartTimer.unref();
  }

  // Resolves once the child has exited (SIGKILL after graceMs).
  stop(graceMs = 15_000) {
    this.wanted = false;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.proc;
    if (!child) return Promise.resolve();
    return new Promise((resolve) => {
      this.exitWaiters.push(resolve);
      child.kill("SIGTERM");
      setTimeout(() => {
        if (this.proc === child) {
          this.log(`did not exit after ${graceMs / 1000}s; sending SIGKILL`);
          child.kill("SIGKILL");
        }
      }, graceMs).unref();
    });
  }

  async restart(graceMs) {
    await this.stop(graceMs);
    this.backoffMs = this.minBackoffMs;
    this.start();
  }

  status() {
    return {
      running: Boolean(this.proc),
      pid: this.proc ? this.proc.pid : null,
      uptimeSeconds: this.startedAt ? Math.round((Date.now() - this.startedAt) / 1000) : null,
      restarts: this.restarts,
      lastExit: this.lastExit,
      fatal: this.fatal,
    };
  }
}

module.exports = { Supervised };
