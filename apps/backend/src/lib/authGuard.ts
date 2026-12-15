import { randomUUID, createHash } from "crypto";
import type { Request, Response } from "express";
import { prisma } from "./prisma.js";
import { getEnv } from "../config/env.js";
import { isIpAbuseWhitelisted } from "./antiAbuseWhitelist.js";
import { getCacheDriver } from "./cache.js";
import { verifyJwtWithPurpose } from "./jwt.js";

export const AUTH_COOKIE = "bio_sid";

export const MAX_FREE_ATTEMPTS = 3;
export const AUTH_COOKIE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type FingerprintKind = "IP" | "COOKIE" | "UA" | "ACCOUNT";

export interface Fingerprint {
  ip: string;
  cookie: string;
  userAgent: string;
}

export interface BlockResult {
  permanent: boolean;
  retryAfterSeconds: number | null;
  failCount: number;
}

export interface PenaltyInfo {
  permanent: boolean;
  penaltyMinutes: number | null;
  expiresAt: Date | null;
  failCount: number;
}

export interface AuthAccount {
  id: string;
  username: string | null;
  trustedIp: boolean;
}

declare global {
  namespace Express {
    interface Request {
      authFingerprint?: Fingerprint;
    }
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function normalizeIp(ip: string): string {
  return ip.replace(/^::ffff:/, "").trim();
}

function getCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function fingerprintFromRequest(req: Request, res: Response): Fingerprint {
  const ip = normalizeIp(req.ip ?? "");
  const userAgent = String(req.headers["user-agent"] ?? "unknown").slice(0, 512);

  const existing = getCookie(req, AUTH_COOKIE);
  if (existing && existing.length > 0 && existing.length <= 200) {
    return { ip, cookie: sha256(existing), userAgent };
  }

  const value = randomUUID();
  res.cookie(AUTH_COOKIE, value, {
    httpOnly: true,
    secure: req.secure,
    sameSite: "lax",
    maxAge: AUTH_COOKIE_TTL_MS,
    path: "/",
  });

  return { ip, cookie: sha256(value), userAgent };
}

function lockDurationMs(): number | null {
  const minutes = getEnv().AUTH_LOCK_DURATION_MINUTES;
  if (minutes <= 0) return null;
  return minutes * 60 * 1000;
}

interface BlockRow {
  failCount: number;
  permanent: boolean;
  lockedUntil: Date | null;
}

function isBlocked(row: BlockRow, now = Date.now()): boolean {
  return row.permanent || (row.lockedUntil !== null && row.lockedUntil.getTime() > now);
}

function retryAfterSeconds(rows: BlockRow[]): number | null {
  let max = 0;
  for (const row of rows) {
    if (row.permanent) continue;
    if (row.lockedUntil) {
      const seconds = Math.max(1, Math.ceil((row.lockedUntil.getTime() - Date.now()) / 1000));
      if (seconds > max) max = seconds;
    }
  }
  return max > 0 ? max : null;
}

/** Test-support helper: wipe the in-process fallback sub-threshold counter.
 *  The map is keyed partly by client IP, which all tests share (127.0.0.1), so
 *  without a reset an earlier file's failures leak into a later file's lockout
 *  assertions even after `prisma.authBan.deleteMany()`. Cache-driver counts
 *  are keyed per fingerprint and expire via SUBTHRESHOLD_TTL_MS; tests use
 *  unique fingerprints per case. Production lockout above the threshold is
 *  persisted in the authBan table regardless. */
export function resetAuthGuardSubthresholds(): void {
  localSubthresholdCounts.clear();
}

const SUBTHRESHOLD_TTL_MS = 30 * 60 * 1000;
const SUBTHRESHOLD_CACHE_PREFIX = "auth:subthreshold:";

/**
 * In-process fallback counters, used ONLY when the shared cache driver is
 * unavailable (incr returns null). The previous get/set implementation
 * failed open in exactly that case: every read returned 0, every write was
 * swallowed by the driver, the threshold was never reached, and no authBan
 * row was ever written — unlimited password attempts. A per-instance
 * fallback degrades multi-instance accuracy but keeps lockout enforced.
 */
const localSubthresholdCounts = new Map<string, { count: number; expiresAt: number }>();

function subthresholdCacheKey(kind: FingerprintKind, value: string): string {
  return `${SUBTHRESHOLD_CACHE_PREFIX}${kind}\u0000${value}`;
}

function localIncrSubthreshold(key: string): number {
  const now = Date.now();
  const entry = localSubthresholdCounts.get(key);
  const count = entry && now <= entry.expiresAt ? entry.count + 1 : 1;
  localSubthresholdCounts.set(key, { count, expiresAt: now + SUBTHRESHOLD_TTL_MS });
  return count;
}

/**
 * Atomically increment the sub-threshold tally for one fingerprint field and
 * return the new count (including the current attempt). Shared-cache
 * increments keep multi-instance deployments consistent; the local fallback
 * keeps enforcement alive when the cache backend is down.
 */
async function incrSubthreshold(kind: FingerprintKind, value: string): Promise<number> {
  const key = subthresholdCacheKey(kind, value);
  try {
    const shared = await getCacheDriver().incr(key, SUBTHRESHOLD_TTL_MS);
    if (shared !== null) return shared;
  } catch {
    // fall through to the in-process counter
  }
  return localIncrSubthreshold(key);
}

async function clearSubthreshold(kind: FingerprintKind, value: string): Promise<void> {
  const key = subthresholdCacheKey(kind, value);
  localSubthresholdCounts.delete(key);
  try {
    await getCacheDriver().del(key);
  } catch {
    // Cache failure: best effort — the local tally is already cleared and
    // the persistent authBan row (when locking) is the source of truth.
  }
}

async function applyLockout(
  kind: FingerprintKind,
  value: string,
  failCount: number
): Promise<PenaltyInfo> {
  let permanent = false;
  let lockedUntil: Date | null = null;

  if (failCount > MAX_FREE_ATTEMPTS) {
    const durationMs = lockDurationMs();
    if (durationMs === null) {
      permanent = true;
    } else {
      lockedUntil = new Date(Date.now() + durationMs);
    }
  }

  if (permanent || lockedUntil !== null) {
    await prisma.authBan.upsert({
      where: { kind_value: { kind, value } },
      update: { failCount, permanent, lockedUntil },
      create: { kind, value, failCount, permanent, lockedUntil },
    });
    await clearSubthreshold(kind, value);
  }

  const locked = permanent || lockedUntil !== null;
  return {
    permanent,
    penaltyMinutes: locked && !permanent ? getEnv().AUTH_LOCK_DURATION_MINUTES : null,
    expiresAt: lockedUntil,
    failCount,
  };
}

export async function recordFailure(
  fingerprint: Fingerprint,
  account?: AuthAccount | null
): Promise<PenaltyInfo[]> {
  if (await isIpAbuseWhitelisted(fingerprint.ip)) return [];

  const penalties: PenaltyInfo[] = [];
  const fields: Array<[FingerprintKind, string]> = [
    ["IP", fingerprint.ip],
    ["COOKIE", fingerprint.cookie],
    ["UA", fingerprint.userAgent],
  ];
  if (account) {
    fields.push(["ACCOUNT", account.id]);
  }

  for (const [kind, value] of fields) {
    const existing = await prisma.authBan.findUnique({ where: { kind_value: { kind, value } } });
    // Atomic increment first (includes this attempt), then reconcile with any
    // persisted ban count. cacheCount-1 is the pre-existing tally; taking the
    // max with the persisted failCount preserves the old semantics when a
    // prior ban row exists but the sub-threshold tally was cleared at lock
    // time. Concurrent attempts now receive distinct counts instead of
    // racing on a get-then-set pair.
    const cacheCount = await incrSubthreshold(kind, value);
    const count = Math.max(existing?.failCount ?? 0, cacheCount - 1) + 1;
    penalties.push(await applyLockout(kind, value, count));
  }

  return penalties;
}

export async function recordSuccess(fingerprint: Fingerprint, accountId?: string | null): Promise<void> {
  await prisma.authBan.deleteMany({
    where: { kind: { in: ["IP", "COOKIE", "UA"] }, value: { in: [fingerprint.ip, fingerprint.cookie, fingerprint.userAgent] } },
  });
  await clearSubthreshold("IP", fingerprint.ip);
  await clearSubthreshold("COOKIE", fingerprint.cookie);
  await clearSubthreshold("UA", fingerprint.userAgent);

  if (accountId) {
    await prisma.authBan.deleteMany({
      where: { kind: "ACCOUNT", value: accountId },
    });
    await clearSubthreshold("ACCOUNT", accountId);
    await prisma.user.update({
      where: { id: accountId },
      data: { lastLoginIp: fingerprint.ip, lastLoginAt: new Date() },
    });
    await prisma.authLog.deleteMany({
      where: { accountId, kind: "login_failed" },
    });
  }
}

export async function fingerprintBlock(fingerprint: Fingerprint): Promise<BlockResult | null> {
  if (await isIpAbuseWhitelisted(fingerprint.ip)) return null;

  const rows = await prisma.authBan.findMany({
    where: {
      OR: [
        { kind: "IP", value: fingerprint.ip },
        { kind: "COOKIE", value: fingerprint.cookie },
        { kind: "UA", value: fingerprint.userAgent },
      ],
    },
  });

  const blocked = rows.filter((row) => isBlocked(row));
  if (blocked.length === 0) {
    await prisma.authBan.deleteMany({
      where: { id: { in: rows.map((row) => row.id) } },
    });
    return null;
  }

  return {
    permanent: blocked.some((row) => row.permanent),
    retryAfterSeconds: retryAfterSeconds(blocked),
    failCount: Math.max(...rows.map((row) => row.failCount), 0),
  };
}

export async function accountBlock(accountId: string): Promise<BlockResult | null> {
  const row = await prisma.authBan.findUnique({
    where: { kind_value: { kind: "ACCOUNT", value: accountId } },
  });

  if (!row || !isBlocked(row)) {
    if (row) {
      await prisma.authBan.deleteMany({ where: { id: row.id } });
    }
    return null;
  }

  return {
    permanent: row.permanent,
    retryAfterSeconds: row.permanent ? null : row.lockedUntil ? Math.max(1, Math.ceil((row.lockedUntil.getTime() - Date.now()) / 1000)) : null,
    failCount: row.failCount,
  };
}

export async function logAuthFailure(input: {
  fingerprint: Fingerprint;
  username: string | null;
  accountId: string | null;
  reason: string;
  penalty?: PenaltyInfo | null;
}): Promise<void> {
  await prisma.authLog.create({
    data: {
      kind: "login_failed",
      username: input.username,
      accountId: input.accountId,
      ip: input.fingerprint.ip,
      userAgentHash: sha256(input.fingerprint.userAgent),
      fingerprint: input.fingerprint.cookie,
      reason: input.reason,
      penaltyMinutes: input.penalty?.penaltyMinutes ?? null,
      permanent: input.penalty?.permanent ?? false,
      triggeredBy: input.penalty && input.penalty.failCount > MAX_FREE_ATTEMPTS ? `${input.penalty.failCount} failed attempts` : null,
      expiresAt: input.penalty?.expiresAt ?? null,
    },
  });
}

async function findUserByIdentifier(identifier: string) {
  const lower = identifier.toLowerCase();
  return prisma.user.findFirst({
    where: { OR: [{ email: lower }, { username: lower }] },
    select: { id: true, username: true, email: true, registeredIp: true, lastLoginIp: true },
  });
}

function userFromTwoFactorToken(token: string): { id: string } | null {
  try {
    const payload = verifyJwtWithPurpose(token, "twofactor");
    return { id: payload.userId };
  } catch {
    return null;
  }
}

export async function resolveAuthAccount(
  path: string,
  body: Record<string, unknown> | undefined,
  ip: string
): Promise<AuthAccount | null> {
  let user: { id: string; username: string; registeredIp: string | null; lastLoginIp: string | null } | null = null;

  if (path.startsWith("/2fa")) {
    const token = typeof body?.token === "string" ? body.token : "";
    const account = userFromTwoFactorToken(token);
    if (account) {
      user = await prisma.user.findUnique({
        where: { id: account.id },
        select: { id: true, username: true, registeredIp: true, lastLoginIp: true },
      });
    }
  } else if (typeof body?.identifier === "string") {
    user = await findUserByIdentifier(body.identifier);
  }

  if (!user) return null;

  return {
    id: user.id,
    username: user.username,
    trustedIp: user.registeredIp === ip || user.lastLoginIp === ip,
  };
}

export function penaltyFromBlock(block: BlockResult): PenaltyInfo {
  return {
    permanent: block.permanent,
    penaltyMinutes: block.permanent ? null : block.retryAfterSeconds ? Math.ceil(block.retryAfterSeconds / 60) : null,
    expiresAt: block.permanent ? null : new Date(Date.now() + (block.retryAfterSeconds ?? 0) * 1000),
    failCount: block.failCount,
  };
}

export function pickWorstPenalty(penalties: PenaltyInfo[]): PenaltyInfo | null {
  const locked = penalties.filter((p) => p.permanent || p.penaltyMinutes !== null);
  if (locked.length === 0) return null;
  const permanent = locked.some((p) => p.permanent);
  const last = locked[locked.length - 1];
  return { permanent, penaltyMinutes: last.penaltyMinutes, expiresAt: last.expiresAt, failCount: last.failCount };
}
