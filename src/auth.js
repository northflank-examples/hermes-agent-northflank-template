"use strict";

// Login session + request-origin helpers for the wrapper. No dependencies, so
// they are unit-testable outside the container.

const crypto = require("node:crypto");

const COOKIE_NAME = "nf_hermes_session";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

// Session key: HMAC(SETUP_SESSION_SECRET, SETUP_PASSWORD). Changing either
// value signs everyone out. SETUP_SESSION_SECRET is optional. Without it,
// sessions still survive restarts, but are derived from the password alone.
function sessionKey(password, secret) {
  return crypto
    .createHmac("sha256", `nf-hermes-session:${secret || ""}`)
    .update(password)
    .digest();
}

function sign(key, payload) {
  return crypto.createHmac("sha256", key).update(payload).digest("base64url");
}

function mintSession(key, nowSeconds = Math.floor(Date.now() / 1000)) {
  const exp = nowSeconds + SESSION_TTL_SECONDS;
  const nonce = crypto.randomBytes(9).toString("base64url");
  const payload = `v1.${exp}.${nonce}`;
  return `${payload}.${sign(key, payload)}`;
}

function verifySession(key, token, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") return false;
  const exp = Number.parseInt(parts[1], 10);
  if (!Number.isFinite(exp) || exp <= nowSeconds) return false;
  const payload = parts.slice(0, 3).join(".");
  const expected = Buffer.from(sign(key, payload));
  const actual = Buffer.from(parts[3]);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

// Constant-time password check (hash both sides so lengths always match).
function passwordMatches(candidate, password) {
  const a = crypto.createHash("sha256").update(String(candidate ?? "")).digest();
  const b = crypto.createHash("sha256").update(String(password ?? "")).digest();
  return crypto.timingSafeEqual(a, b) && Boolean(password);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    if (!name || name in out) continue;
    out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

// Cookie header without our session cookie, so it never reaches Hermes.
function stripCookie(header, name = COOKIE_NAME) {
  return String(header || "")
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p && !p.startsWith(`${name}=`))
    .join("; ");
}

function isHttps(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  return proto === "https" || Boolean(req.socket && req.socket.encrypted);
}

function sessionCookie(value, req, maxAge = SESSION_TTL_SECONDS) {
  const attrs = [`${COOKIE_NAME}=${value}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${maxAge}`];
  if (isHttps(req)) attrs.push("Secure");
  return attrs.join("; ");
}

function clearedCookie(req) {
  return sessionCookie("", req, 0);
}

// The public host the browser addressed (Northflank's edge keeps Host intact,
// but honour X-Forwarded-Host if a proxy in front rewrote it).
function publicHost(req) {
  const fwd = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  return (fwd || String(req.headers.host || "")).toLowerCase();
}

// Same-origin check for state-changing requests and WebSocket upgrades. We
// strip Hermes's own Origin guard when proxying (it only knows its loopback
// address), so this replaces it. A missing Origin header is allowed: browsers
// always send one on cross-origin POSTs and WebSocket handshakes, so only
// non-browser clients (curl) omit it, and they still need the session cookie.
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (Array.isArray(origin)) return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  return url.host.toLowerCase() === publicHost(req);
}

// Post-login redirect target: same-origin relative paths only.
function safeNext(next) {
  const p = String(next || "/");
  if (!p.startsWith("/") || p.startsWith("//") || p.includes("\\")) return "/";
  if (/[\u0000-\u001f\u007f]/.test(p)) return "/";
  if (p.startsWith("/login") || p.startsWith("/logout")) return "/";
  return p;
}

// Small in-memory brute-force brake for /login, keyed by client IP.
class LoginLimiter {
  constructor({ max = 10, windowMs = 15 * 60 * 1000 } = {}) {
    this.max = max;
    this.windowMs = windowMs;
    this.failures = new Map();
  }
  blocked(ip, now = Date.now()) {
    const rec = this.failures.get(ip);
    if (!rec) return false;
    if (now - rec.first > this.windowMs) {
      this.failures.delete(ip);
      return false;
    }
    return rec.count >= this.max;
  }
  fail(ip, now = Date.now()) {
    const rec = this.failures.get(ip);
    if (!rec || now - rec.first > this.windowMs) this.failures.set(ip, { first: now, count: 1 });
    else rec.count += 1;
  }
  reset(ip) {
    this.failures.delete(ip);
  }
}

function clientIp(req) {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return fwd || (req.socket && req.socket.remoteAddress) || "unknown";
}

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_SECONDS,
  sessionKey,
  mintSession,
  verifySession,
  passwordMatches,
  parseCookies,
  stripCookie,
  sessionCookie,
  clearedCookie,
  publicHost,
  originAllowed,
  safeNext,
  LoginLimiter,
  clientIp,
};
