import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { getEnv } from "../config/env.js";
import { prisma } from "./prisma.js";

export interface CacheDriver {
  readonly kind: "memory" | "redis" | "file" | "db";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlMs: number): Promise<void>;
  del(key: string): Promise<void>;
  /**
   * Atomically increment the integer counter at `key` (missing/expired starts
   * at 1), refresh its TTL (sliding window), and return the new value.
   * Returns `null` when the backend is unavailable so security-sensitive
   * callers (auth lockout, registration probes) can fall back to an
   * in-process counter instead of silently losing the count — the plain
   * get/set pair is NOT atomic and races under concurrent/distributed load.
   */
  incr(key: string, ttlMs: number): Promise<number | null>;
  /**
   * Liveness probe used by the /api/health endpoint. Drivers without a remote
   * endpoint (memory/file/db) always come back healthy; the redis driver does a
   * real PING. Never results in a degraded health status — the cache is
   * best-effort by design and the app falls back to the upstream source.
   */
  ping(): Promise<{ ok: boolean; detail: string }>;
}

const MEMORY_CAP = 5000;

class MemoryDriver implements CacheDriver {
  readonly kind = "memory" as const;

  async ping(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "in-process memory driver, nothing to ping" };
  }
  private store = new Map<string, { value: string; expiresAt: number }>();
  private timer: NodeJS.Timeout | null = null;

  constructor() {
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
  }

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    if (this.store.size >= MEMORY_CAP) {
      this.sweep();
    }
    this.store.set(key, { value, expiresAt: Date.now() + Math.max(1, ttlMs) });
  }

  async del(key: string): Promise<void> {
    this.store.delete(key);
  }

  async incr(key: string, ttlMs: number): Promise<number | null> {
    // No await in this body: the read-modify-write is atomic within the process.
    const now = Date.now();
    const entry = this.store.get(key);
    let count = 1;
    if (entry && now <= entry.expiresAt) {
      const current = Number.parseInt(entry.value, 10);
      count = Number.isFinite(current) ? current + 1 : 1;
    }
    if (this.store.size >= MEMORY_CAP && !entry) this.sweep();
    this.store.set(key, { value: String(count), expiresAt: now + Math.max(1, ttlMs) });
    return count;
  }

  private sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (now > entry.expiresAt) this.store.delete(key);
    }
    if (this.store.size > MEMORY_CAP) {
      const oldest = [...this.store.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      const overflow = this.store.size - MEMORY_CAP;
      for (let i = 0; i < overflow && i < oldest.length; i++) {
        this.store.delete(oldest[i][0]);
      }
    }
  }
}

class RedisDriver implements CacheDriver {
  readonly kind = "redis" as const;
  private client: import("ioredis").Redis | null = null;
  private warned = false;
  private connected = false;

  private warnOnce(message: string): void {
    if (this.warned) return;
    this.warned = true;
    console.warn(message);
  }

  private async clientOrNull(): Promise<import("ioredis").Redis | null> {
    if (this.client && this.connected) return this.client;
    const url = getEnv().CACHE_REDIS_URL;
    if (!url) {
      this.warnOnce("[cache] CACHE_REDIS_URL is unset; cache reads will miss.");
      return null;
    }
    try {
      const { Redis } = await import("ioredis");
      this.client = new Redis(url, {
        maxRetriesPerRequest: 1,
        connectTimeout: 3000,
        lazyConnect: true,
        enableOfflineQueue: false,
        retryStrategy: () => null,
      });
      this.connected = false;
      let pending = 1;
      this.client.on("error", () => {});
      this.client.on("connect", () => {
        this.connected = true;
      });
      this.client.on("close", () => {
        this.connected = false;
        if (pending-- <= 0) this.warnOnce("[cache] Redis connection closed; cache reads will miss until reconnect.");
      });
      const ok = await this.client.connect().catch(() => false);
      this.connected = ok !== false;
      if (!this.connected) {
        this.warnOnce("[cache] Could not connect to Redis; cache reads will miss (falling back to upstream source).");
      }
      return this.connected ? this.client : null;
    } catch {
      this.warnOnce("[cache] Could not initialize ioredis; cache reads will miss.");
      return null;
    }
  }

  async get(key: string): Promise<string | null> {
    const client = await this.clientOrNull();
    if (!client) return null;
    try {
      const value = await client.get(key);
      return typeof value === "string" ? value : null;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    const client = await this.clientOrNull();
    if (!client) return;
    try {
      await client.set(key, value, "PX", Math.max(1, ttlMs));
    } catch {
      // best-effort; upstream source will be consulted instead
    }
  }

  async del(key: string): Promise<void> {
    const client = await this.clientOrNull();
    if (!client) return;
    try {
      await client.del(key);
    } catch {
      // best-effort
    }
  }

  async incr(key: string, ttlMs: number): Promise<number | null> {
    const client = await this.clientOrNull();
    if (!client) return null;
    try {
      // Lua: GET+INCR+SET/PEXPIRE in one atomic step. tonumber() also
      // tolerates legacy non-integer values at the key (resets to 1)
      // instead of erroring like a bare INCR would.
      const result = await client.eval(
        "local v = tonumber(redis.call('GET', KEYS[1])); local n = (v or 0) + 1; redis.call('SET', KEYS[1], n, 'PX', ARGV[1]); return n",
        1,
        key,
        String(Math.max(1, ttlMs)),
      );
      return typeof result === "number" ? result : Number(result);
    } catch {
      return null;
    }
  }

  async ping(): Promise<{ ok: boolean; detail: string }> {
    const client = await this.clientOrNull();
    if (!client) return { ok: false, detail: "REDIS unreachable or CACHE_REDIS_URL not configured" };
    try {
      const reply = await client.ping();
      return { ok: reply === "PONG", detail: reply === "PONG" ? "PONG" : `unexpected reply: ${reply}` };
    } catch {
      return { ok: false, detail: "ioredis PING failed" };
    }
  }
}

class FileDriver implements CacheDriver {
  readonly kind = "file" as const;
  private dir: string | null = null;

  private async dirPath(): Promise<string | null> {
    if (this.dir) return this.dir;
    const configured = getEnv().CACHE_FILE_DIR;
    const base = configured || path.resolve(process.cwd(), "data", "cache");
    try {
      mkdirSync(base, { recursive: true });
      this.dir = base;
      return base;
    } catch {
      return null;
    }
  }

  private fileFor(key: string): string {
    const hash = createHash("sha256").update(key).digest("hex");
    return path.join(this.dir!, `${hash}.json`);
  }

  async get(key: string): Promise<string | null> {
    const dir = await this.dirPath();
    if (!dir) return null;
    const file = this.fileFor(key);
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as {
        value?: unknown;
        expiresAt?: number;
      };
      if (typeof parsed.value !== "string" || typeof parsed.expiresAt !== "number") {
        unlinkSync(file);
        return null;
      }
      if (Date.now() > parsed.expiresAt) {
        unlinkSync(file);
        return null;
      }
      return parsed.value;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    const dir = await this.dirPath();
    if (!dir) return;
    const file = this.fileFor(key);
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ value, expiresAt: Date.now() + Math.max(1, ttlMs) }));
      renameSync(tmp, file);
    } catch {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
    }
  }

  async del(key: string): Promise<void> {
    const dir = await this.dirPath();
    if (!dir) return;
    try {
      unlinkSync(this.fileFor(key));
    } catch {
      // already gone
    }
  }

  async incr(key: string, ttlMs: number): Promise<number | null> {
    const dir = await this.dirPath();
    if (!dir) return null;
    try {
      // Synchronous read-modify-write: atomic within this process. Separate
      // processes sharing one file dir can still race (last rename wins) —
      // use redis/db for multi-instance deployments.
      const file = this.fileFor(key);
      let count = 1;
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as { value?: unknown; expiresAt?: number };
        if (typeof parsed.value === "string" && typeof parsed.expiresAt === "number" && Date.now() <= parsed.expiresAt) {
          const current = Number.parseInt(parsed.value, 10);
          if (Number.isFinite(current)) count = current + 1;
        }
      } catch {
        // missing/corrupt entry starts at 1
      }
      const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      writeFileSync(tmp, JSON.stringify({ value: String(count), expiresAt: Date.now() + Math.max(1, ttlMs) }));
      renameSync(tmp, file);
      return count;
    } catch {
      return null;
    }
  }

  async ping(): Promise<{ ok: boolean; detail: string }> {
    return { ok: true, detail: "on-disk file driver, nothing to ping" };
  }
}

class DbDriver implements CacheDriver {
  readonly kind = "db" as const;

  async get(key: string): Promise<string | null> {
    try {
      const row = await prisma.cacheEntry.findUnique({ where: { key } });
      if (!row) return null;
      if (Date.now() > row.expiresAt.getTime()) {
        await prisma.cacheEntry.deleteMany({ where: { key, expiresAt: { lt: new Date() } } });
        return null;
      }
      return row.value;
    } catch {
      return null;
    }
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    try {
      await prisma.cacheEntry.upsert({
        where: { key },
        update: { value, expiresAt: new Date(Date.now() + Math.max(1, ttlMs)) },
        create: { key, value, expiresAt: new Date(Date.now() + Math.max(1, ttlMs)) },
      });
    } catch {
      // best-effort
    }
  }

  async del(key: string): Promise<void> {
    try {
      await prisma.cacheEntry.deleteMany({ where: { key } });
    } catch {
      // best-effort
    }
  }

  async incr(key: string, ttlMs: number): Promise<number | null> {
    try {
      // Single atomic upsert: expired rows restart at 1, live rows increment.
      // A legacy non-integer value makes the cast fail -> caller falls back
      // to its in-process counter until the row expires.
      const now = new Date();
      const expiresAt = new Date(now.getTime() + Math.max(1, ttlMs));
      const rows = await prisma.$queryRaw<Array<{ value: string }>>`
        INSERT INTO cache_entries (key, value, expires_at)
        VALUES (${key}, '1', ${expiresAt})
        ON CONFLICT (key) DO UPDATE SET
          value = CASE
            WHEN cache_entries.expires_at <= ${now} THEN '1'
            ELSE (cache_entries.value::integer + 1)::text
          END,
          expires_at = EXCLUDED.expires_at
        RETURNING value`;
      const parsed = Number.parseInt(rows[0]?.value ?? "", 10);
      return Number.isFinite(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async ping(): Promise<{ ok: boolean; detail: string }> {
    // The DB-backed driver reuses the database connection the health check
    // already probes, so this never reports a failure of its own.
    return { ok: true, detail: "db-backed driver (database probed separately)" };
  }
}

let instance: CacheDriver | null = null;

export function getCacheDriver(): CacheDriver {
  if (instance) return instance;
  const driver = getEnv().CACHE_DRIVER;
  switch (driver) {
    case "redis":
      instance = new RedisDriver();
      break;
    case "file":
      instance = new FileDriver();
      break;
    case "db":
      instance = new DbDriver();
      break;
    default:
      instance = new MemoryDriver();
  }
  return instance;
}

export function cacheKey(prefix: string, id: string): string {
  return `biop:${prefix}:${id}`;
}