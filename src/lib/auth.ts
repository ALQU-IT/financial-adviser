import "server-only";
import bcrypt from "bcryptjs";
import crypto from "node:crypto";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { and, eq, lt, ne } from "drizzle-orm";
import { db, schema } from "@/lib/db";

export const SESSION_COOKIE = "fa_session";
const SESSION_DAYS = 30;

/** bcrypt only looks at the first 72 bytes; refuse what it would ignore. */
export function passwordProblem(password: string): string | null {
  if (password.length < 8) return "Password must be at least 8 characters.";
  if (Buffer.byteLength(password) > 72)
    return "Password is too long (max 72 bytes).";
  return null;
}

export const MAX_USERNAME = 64;

export async function hashPassword(password: string) {
  return bcrypt.hash(password, 12);
}

export async function verifyPassword(password: string, hash: string) {
  return bcrypt.compare(password, hash);
}

/**
 * Only a hash of the session token is stored, so a copy of the database
 * (backup, snapshot, readable file) does not contain usable sessions.
 */
export function tokenHash(token: string) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export async function createSession(userId: number) {
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  // Opportunistically clear expired sessions.
  db.delete(schema.sessions)
    .where(lt(schema.sessions.expiresAt, new Date()))
    .run();
  db.insert(schema.sessions)
    .values({ token: tokenHash(token), userId, expiresAt })
    .run();
  const cookieStore = await cookies();
  cookieStore.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.COOKIE_SECURE === "true",
    expires: expiresAt,
    path: "/",
  });
}

export async function destroySession() {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (token) {
    db.delete(schema.sessions)
      .where(eq(schema.sessions.token, tokenHash(token)))
      .run();
    cookieStore.delete(SESSION_COOKIE);
  }
}

/**
 * Sign the user out everywhere else. Called when a second factor is added:
 * sessions opened with the password alone must not outlive that change.
 */
export async function revokeOtherSessions(userId: number) {
  const token = (await cookies()).get(SESSION_COOKIE)?.value ?? "";
  db.delete(schema.sessions)
    .where(
      and(
        eq(schema.sessions.userId, userId),
        ne(schema.sessions.token, tokenHash(token))
      )
    )
    .run();
}

export type SessionUser = {
  id: number;
  username: string;
  role: "admin" | "user";
};

export async function getSessionUser(): Promise<SessionUser | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const rows = db
    .select({
      id: schema.users.id,
      username: schema.users.username,
      role: schema.users.role,
      expiresAt: schema.sessions.expiresAt,
    })
    .from(schema.sessions)
    .innerJoin(schema.users, eq(schema.sessions.userId, schema.users.id))
    .where(eq(schema.sessions.token, tokenHash(token)))
    .all();
  const row = rows[0];
  if (!row || row.expiresAt < new Date()) return null;
  return { id: row.id, username: row.username, role: row.role };
}

/** For protected pages/actions: returns the user or redirects to /login. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  return user;
}

export function hasAnyUser(): boolean {
  return db.select({ id: schema.users.id }).from(schema.users).limit(1).all()
    .length > 0;
}
