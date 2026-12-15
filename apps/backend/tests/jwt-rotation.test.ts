import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { resetEnvForTests, getEnv } from "../src/config/env.js";
import { signJwt, verifyJwt, verifyJwtWithPurpose } from "../src/lib/jwt.js";

// Regression coverage for F-005 (JWT key rotation):
// - signJwt always signs with the current secret,
// - verifyJwt accepts that secret and (when configured) the previous one,
// - purpose is enforced,
// - non-HS256 algorithms are rejected (the app only ever issues HS256).

const OLD_SECRET = "old-test-secret-for-rotation-only-0000000000";

describe("JWT rotation", () => {
  afterEach(() => {
    delete process.env.JWT_SECRET_OLD;
    resetEnvForTests();
  });

  test("tokens signed with the current secret verify", () => {
    const token = signJwt({ userId: "u1", purpose: "auth" }, { expiresIn: "5m" });
    const payload = verifyJwt(token);
    assert.equal(payload.userId, "u1");
    assert.equal(payload.purpose, "auth");
  });

  test("tokens signed with the previous secret verify during rotation", () => {
    process.env.JWT_SECRET_OLD = OLD_SECRET;
    resetEnvForTests();
    const legacy = jwt.sign({ userId: "u2", purpose: "auth" }, OLD_SECRET, { expiresIn: "5m" });
    assert.equal(verifyJwt(legacy).userId, "u2");
    // Signing never uses the old secret.
    const fresh = signJwt({ userId: "u3", purpose: "auth" }, { expiresIn: "5m" });
    assert.throws(() => jwt.verify(fresh, OLD_SECRET));
    assert.equal(verifyJwt(fresh).userId, "u3");
  });

  test("purpose is enforced", () => {
    const token = signJwt({ userId: "u4", purpose: "twofactor" }, { expiresIn: "5m" });
    assert.equal(verifyJwtWithPurpose(token, "twofactor").userId, "u4");
    assert.throws(() => verifyJwtWithPurpose(token, "auth"));
  });

  test("non-HS256 tokens are rejected even with the correct secret", () => {
    const token = jwt.sign({ userId: "u5", purpose: "auth" }, getEnv().JWT_SECRET, {
      expiresIn: "5m",
      algorithm: "HS384",
    });
    assert.throws(() => verifyJwt(token));
  });

  test("expired tokens are rejected", () => {
    const token = signJwt({ userId: "u6", purpose: "auth" }, { expiresIn: -10 });
    assert.throws(() => verifyJwt(token));
  });
});
