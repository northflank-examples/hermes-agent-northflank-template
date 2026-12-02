"use strict";

// Minimal process supervisor for the Hermes dashboard and gateway.
//
// Northflank's env-injector is PID 1, so the image's s6-overlay /init cannot
// run (it requires PID 1) and nothing upstream supervises Hermes. This keeps
// each child running: restart on exit with exponential backoff, stream its
// output to our stdout (Northflank logs) with a prefix, and keep recent lines
// in memory for /setup.

const { spawn } = require("node:child_process");

const MAX_LOG_LINES = 400;

class Supervised {
  /**
   * @param {object} opts
   * @param {string} opts.name        log prefix and status key
   * @param {string} opts.command     executable
   * @param {string[]} opts.args
   * @param {object} opts.env
   * @param {string} [opts.cwd]
   * @param {number[]} [opts.fatalExitCodes]  exit codes that mean "do not restart"
   * @param {number} [opts.minBackoffMs]
   * @param {number} [opts.maxBackoffMs]
   * @param {number} [opts.stableAfterMs]     uptime after which backoff resets
   * @param {(line: string) => void} [opts.output]
   */
  constructor(opts) {
    this.name = opts.name;
    this.command = opts.command;
    this.args = opts.args;
    this.env = opts.env;
    this.cwd = opts.cwd;
    this.fatalExitCodes = new Set(opts.fatalExitCodes || []);
    this.minBackoffMs = opts.minBackoffMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 30_000;
    this.stableAfterMs = opts.stableAfterMs ?? 60_000;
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
    let child;
    try {
      child = spawn(this.command, this.args, { env: this.env, cwd: this.cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      this.log(`failed to start: ${err.message}`);
      return this.scheduleRestart();
    }
    this.proc = child;
    this.startedAt = Date.now();
    this.log(`started (pid ${child.pid}): ${this.command} ${this.args.join(" ")}`);
    this.pipe(child.stdout);
    this.pipe(child.stderr);
    child.on("error", (err) => this.log(`process error: ${err.message}`));
    child.on("exit", (code, signal) => this.onExit(child, code, signal));
  }

  onExit(child, code, signal) {
    if (this.proc !== child) return;
    const uptime = Date.now() - (this.startedAt || Date.now());
    this.proc = null;
    this.startedAt = null;
    this.lastExit = { code, signal, at: new Date().toISOString(), uptimeMs: uptime };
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
    if (uptime >= this.stableAfterMs) this.backoffMs = this.minBackoffMs;
    this.scheduleRestart();
  }

  scheduleRestart() {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, this.maxBackoffMs);
    this.restarts += 1;
    this.log(`restarting in ${Math.round(delay / 1000)}s`);
    this.restartTimer = setTimeout(() => this.spawnNow(), delay);
    this.restartTimer.unref?.();
  }

  // Stop the child; resolves once it has exited (SIGKILL after graceMs).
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
      const t = setTimeout(() => {
        if (this.proc === child) {
          this.log(`did not exit after ${graceMs / 1000}s; sending SIGKILL`);
          child.kill("SIGKILL");
        }
      }, graceMs);
      t.unref?.();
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
