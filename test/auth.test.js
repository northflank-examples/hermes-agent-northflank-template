"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const auth = require("../src/auth");

const key = auth.sessionKey("hunter2", "secret");

test("session tokens verify and reject tampering, expiry and other keys", () => {
  const now = 1_000_000;
  const tok = auth.mintSession(key, now);
  assert.equal(auth.verifySession(key, tok, now + 10), true);
  assert.equal(auth.verifySession(key, tok, now + auth.SESSION_TTL_SECONDS + 1), false);
  assert.equal(auth.verifySession(auth.sessionKey("other", "secret"), tok, now), false);
  assert.equal(auth.verifySession(auth.sessionKey("hunter2", "rotated"), tok, now), false);
  const parts = tok.split(".");
  parts[1] = String(Number(parts[1]) + 9999);
  assert.equal(auth.verifySession(key, parts.join("."), now), false);
  assert.equal(auth.verifySession(key, undefined), false);
  assert.equal(auth.verifySession(key, "garbage"), false);
});

test("passwordMatches is exact and never matches an empty configured password", () => {
  assert.equal(auth.passwordMatches("hunter2", "hunter2"), true);
  assert.equal(auth.passwordMatches("hunter3", "hunter2"), false);
  assert.equal(auth.passwordMatches("", ""), false);
  assert.equal(auth.passwordMatches(undefined, "x"), false);
});

test("originAllowed compares against the public host", () => {
  const req = (origin, host, fwd) => ({ headers: { origin, host, "x-forwarded-host": fwd } });
  assert.equal(auth.originAllowed(req(undefined, "a.code.run")), true);
  assert.equal(auth.originAllowed(req("https://a.code.run", "a.code.run")), true);
  assert.equal(auth.originAllowed(req("https://A.code.run", "a.code.run")), true);
  assert.equal(auth.originAllowed(req("https://evil.com", "a.code.run")), false);
  assert.equal(auth.originAllowed(req("https://a.code.run.evil.com", "a.code.run")), false);
  assert.equal(auth.originAllowed(req("null", "a.code.run")), false);
  assert.equal(auth.originAllowed(req("https://pub.example", "internal:8080", "pub.example")), true);
});

test("safeNext only allows same-origin relative paths", () => {
  assert.equal(auth.safeNext("/chat?x=1"), "/chat?x=1");
  assert.equal(auth.safeNext("//evil.com"), "/");
  assert.equal(auth.safeNext("/\\evil.com"), "/");
  assert.equal(auth.safeNext("https://evil.com"), "/");
  assert.equal(auth.safeNext("/login"), "/");
  assert.equal(auth.safeNext("/a\tb"), "/");
  assert.equal(auth.safeNext(null), "/");
});

test("stripCookie removes only the wrapper session cookie", () => {
  assert.equal(auth.stripCookie("a=1; nf_hermes_session=xyz; b=2"), "a=1; b=2");
  assert.equal(auth.stripCookie("nf_hermes_session=xyz"), "");
  assert.equal(auth.stripCookie(undefined), "");
});

test("sessionCookie is HttpOnly, Lax, and Secure only behind https", () => {
  const https = auth.sessionCookie("v", { headers: { "x-forwarded-proto": "https" }, socket: {} });
  assert.match(https, /HttpOnly/);
  assert.match(https, /SameSite=Lax/);
  assert.match(https, /Secure/);
  assert.doesNotMatch(auth.sessionCookie("v", { headers: {}, socket: {} }), /Secure/);
});

test("LoginLimiter blocks after max failures within the window", () => {
  const l = new auth.LoginLimiter({ max: 3, windowMs: 1000 });
  for (let i = 0; i < 3; i++) l.fail("ip", 0);
  assert.equal(l.blocked("ip", 10), true);
  assert.equal(l.blocked("ip", 2000), false);
  l.fail("ip2", 0);
  l.reset("ip2");
  assert.equal(l.blocked("ip2", 1), false);
});
