import "server-only";
import crypto from "node:crypto";
import { headers } from "next/headers";

/*
 * In-memory limits for the unauthenticated sign-in steps. The app runs as a
 * single Node process, so process memory is the right place: nothing to set
 * up, and a restart simply forgets old failures.
 */

type Window = { count: number; resetAt: number };

class FailureCounter {
  private map = new Map<string, Window>();
  constructor(
    private readonly max: number,
    private readonly windowMs: number
  ) {}

  /** True when the key has used up its failures for the current window. */
  blocked(key: string): boolean {
    const w = this.map.get(key);
    if (!w) return false;
    if (w.resetAt <= Date.now()) {
      this.map.delete(key);
      return false;
    }
    return w.count >= this.max;
  }

  fail(key: string) {
    const now = Date.now();
    const w = this.map.get(key);
    if (!w || w.resetAt <= now) {
      if (this.map.size >= MAX_KEYS) this.makeRoom(now);
      this.map.set(key, { count: 1, resetAt: now + this.windowMs });
    } else {
      w.count++;
    }
  }

  /** Take back one fail(): the attempt it stood for turned out fine. */
  refund(key: string) {
    const w = this.map.get(key);
    if (w && --w.count <= 0) this.map.delete(key);
  }

  reset(key: string) {
    this.map.delete(key);
  }

  private makeRoom(now: number) {
    for (const [k, w] of this.map) if (w.resetAt <= now) this.map.delete(k);
    // Still full: drop the oldest key (Maps iterate in insertion order).
    if (this.map.size >= MAX_KEYS) this.map.delete(this.map.keys().next().value!);
  }
}

/** Upper bound on remembered keys, so the counters cannot grow forever. */
const MAX_KEYS = 10_000;

const FIFTEEN_MIN = 15 * 60 * 1000;

/** Wrong passwords per client address. */
export const loginFailuresByClient = new FailureCounter(10, FIFTEEN_MIN);
/**
 * Wrong passwords per username, from anywhere. The client address is only as
 * trustworthy as the proxy in front, so this is what really bounds guessing.
 * Higher than the per-client limit: it is also what a stranger could use to
 * keep the owner from signing in (existing sessions are not affected).
 */
export const loginFailuresByAccount = new FailureCounter(30, FIFTEEN_MIN);
/** Wrong passwords when confirming a security change, per user id. */
export const confirmFailuresByUser = new FailureCounter(10, FIFTEEN_MIN);
/** Wrong second-factor codes per account, across all pending sign-ins. */
export const secondFactorFailuresByUser = new FailureCounter(10, FIFTEEN_MIN);

/**
 * The client's address. Behind the bundled Caddy proxy X-Forwarded-For is
 * set by Caddy itself; when the app port is exposed directly the header is
 * client-controlled, so loginFailuresByAccount is the backstop.
 */
export async function clientKey(): Promise<string> {
  const h = await headers();
  const xff = h.get("x-forwarded-for");
  const ip = xff ? xff.split(",").pop()!.trim() : h.get("x-real-ip");
  return ip || "unknown";
}

/** Fixed-size key, whatever length of username was submitted. */
export function accountKey(username: string): string {
  return crypto.createHash("sha256").update(username).digest("base64");
}

/**
 * Caps how many password hashes run at once, so a burst of sign-in attempts
 * cannot monopolise the single server process. Extra callers wait in a short
 * queue; beyond that they are turned away.
 */
const MAX_CONCURRENT_HASHES = 2;
const MAX_QUEUED_HASHES = 16;
let running = 0;
const queue: (() => void)[] = [];

export async function withHashSlot<T>(fn: () => Promise<T>): Promise<T | null> {
  if (running >= MAX_CONCURRENT_HASHES) {
    if (queue.length >= MAX_QUEUED_HASHES) return null;
    // Resolved by a finishing caller, which hands its slot over.
    await new Promise<void>((resolve) => queue.push(resolve));
  } else {
    running++;
  }
  try {
    return await fn();
  } finally {
    const next = queue.shift();
    if (next) next();
    else running--;
  }
}
