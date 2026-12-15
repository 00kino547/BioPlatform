import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { getCacheDriver } from "../src/lib/cache.js";
import {
  recordFailure,
  fingerprintBlock,
  resetAuthGuardSubthresholds,
  type Fingerprint,
} from "../src/lib/authGuard.js";
import { prisma } from "../src/lib/prisma.js";
import { recordRegProbe, isRegistrationProbeAllowed } from "../src/middleware/rateLimit.js";

// Regression coverage for the distributed rate-limit rewrite:
// - incr must be atomic (no lost updates under concurrent callers),
// - concurrent auth failures must still reach the lockout threshold,
// - registration probes must block after REG_PROBE_MAX duplicates.
// The previous get-then-set implementation raced (all concurrent callers
// read the same count and wrote it back) and failed open when the cache
// backend was unavailable.

const TEST_IP = "203.0.113.201";

describe("cache incr atomicity", () => {
  test("concurrent increments each return a distinct count", async () => {
    const driver = getCacheDriver();
    const key = `test:incr:${process.pid}`;
    await driver.del(key);
    const results = await Promise.all(
      Array.from({ length: 100 }, () => driver.incr(key, 60_000)),
    );
    const sorted = [...results].sort((a, b) => (a ?? 0) - (b ?? 0));
    assert.deepEqual(sorted, Array.from({ length: 100 }, (_, i) => i + 1));
    await driver.del(key);
  });

  test("an expired counter restarts at 1", async () => {
    const driver = getCacheDriver();
    const key = `test:incr-ttl:${process.pid}`;
    await driver.del(key);
    assert.equal(await driver.incr(key, 40), 1);
    assert.equal(await driver.incr(key, 40), 2);
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(await driver.incr(key, 40), 1);
    await driver.del(key);
  });
});

describe("auth lockout under concurrency", () => {
  const fingerprint: Fingerprint = {
    ip: TEST_IP,
    cookie: "cache-incr-cookie-fingerprint",
    userAgent: "cache-incr-test-agent",
  };

  before(async () => {
    await prisma.authBan.deleteMany({
      where: { value: { in: [fingerprint.ip, fingerprint.cookie, fingerprint.userAgent] } },
    });
    resetAuthGuardSubthresholds();
  });

  after(async () => {
    await prisma.authBan.deleteMany({
      where: { value: { in: [fingerprint.ip, fingerprint.cookie, fingerprint.userAgent] } },
    });
    resetAuthGuardSubthresholds();
  });

  test("six concurrent failures produce a persisted lockout", async () => {
    await Promise.all(Array.from({ length: 6 }, () => recordFailure(fingerprint)));
    const row = await prisma.authBan.findUnique({
      where: { kind_value: { kind: "IP", value: fingerprint.ip } },
    });
    assert.ok(row, "expected a persisted authBan row for the IP fingerprint");
    assert.ok(row!.failCount >= 4, `expected failCount >= 4, got ${row!.failCount}`);
    const block = await fingerprintBlock(fingerprint);
    assert.ok(block, "expected fingerprintBlock to report the lockout");
  });
});

describe("registration probes", () => {
  test("blocks after the max duplicate registrations from one IP", async () => {
    const ip = "203.0.113.202";
    for (let i = 0; i < 10; i++) {
      assert.equal(await isRegistrationProbeAllowed(ip), true, `attempt ${i + 1} should be allowed`);
      await recordRegProbe(ip);
    }
    assert.equal(await isRegistrationProbeAllowed(ip), false);
  });

  test("concurrent probes are counted without lost updates", async () => {
    const ip = "203.0.113.203";
    await Promise.all(Array.from({ length: 20 }, () => recordRegProbe(ip)));
    assert.equal(await isRegistrationProbeAllowed(ip), false);
  });
});
