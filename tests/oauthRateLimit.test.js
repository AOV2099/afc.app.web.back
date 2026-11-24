import assert from "node:assert/strict";
import test from "node:test";

import { createOAuthRateLimit } from "../src/middleware/oauthRateLimit.js";

function response() {
  return {
    headers: {},
    statusCode: 200,
    payload: null,
    set(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

test("limits repeated OAuth starts by trusted request IP", () => {
  const middleware = createOAuthRateLimit({ limit: 2, windowMs: 60_000, scope: "test" });
  const req = { ip: "203.0.113.10" };
  let nextCalls = 0;

  const first = response();
  const second = response();
  const third = response();
  middleware(req, first, () => nextCalls++);
  middleware(req, second, () => nextCalls++);
  middleware(req, third, () => nextCalls++);

  assert.equal(nextCalls, 2);
  assert.equal(third.statusCode, 429);
  assert.equal(third.payload.code, "oauth_rate_limited");
  assert.equal(
    third.payload.message,
    "Demasiados intentos de acceso. Espera un minuto e intenta nuevamente.",
  );
  assert.equal(third.headers["Retry-After"], "60");
});

test("supports a custom 429 code and message without changing limit behavior", () => {
  const middleware = createOAuthRateLimit({
    limit: 1,
    windowMs: 60_000,
    scope: "bulk-preview-test",
    code: "bulk_student_import_preview_rate_limited",
    message: "Demasiadas validaciones de archivos CSV.",
  });
  const req = { ip: "203.0.113.11" };
  let nextCalls = 0;

  middleware(req, response(), () => nextCalls++);
  const rejected = response();
  middleware(req, rejected, () => nextCalls++);

  assert.equal(nextCalls, 1);
  assert.equal(rejected.statusCode, 429);
  assert.deepEqual(rejected.payload, {
    ok: false,
    code: "bulk_student_import_preview_rate_limited",
    message: "Demasiadas validaciones de archivos CSV.",
  });
});

test("a custom key limits per account, so many students behind one IP are not blocked", () => {
  const middleware = createOAuthRateLimit({
    limit: 2,
    windowMs: 60_000,
    scope: "login-account-test",
    key: (req) => String(req.body?.email || "").toLowerCase(),
  });
  let nextCalls = 0;
  const sameCampusIp = "198.51.100.20";

  for (let i = 0; i < 50; i += 1) {
    middleware({ ip: sameCampusIp, body: { email: `alumno${i}@aragon.unam.mx` } }, response(), () => nextCalls++);
  }
  assert.equal(nextCalls, 50);

  const target = { ip: sameCampusIp, body: { email: "Objetivo@aragon.unam.mx" } };
  middleware(target, response(), () => nextCalls++);
  middleware({ ip: "203.0.113.99", body: { email: "objetivo@aragon.unam.mx" } }, response(), () => nextCalls++);
  const blocked = response();
  middleware(target, blocked, () => nextCalls++);
  assert.equal(blocked.statusCode, 429);
  assert.equal(nextCalls, 52);
});

test("a custom key falls back to the IP when the request has no account", () => {
  const middleware = createOAuthRateLimit({ limit: 1, windowMs: 60_000, scope: "fallback-test", key: () => "" });
  const req = { ip: "203.0.113.50", body: {} };
  let nextCalls = 0;
  middleware(req, response(), () => nextCalls++);
  const blocked = response();
  middleware(req, blocked, () => nextCalls++);
  assert.equal(nextCalls, 1);
  assert.equal(blocked.statusCode, 429);
});
