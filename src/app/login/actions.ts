"use server";

import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { db, schema } from "@/lib/db";
import {
  createSession,
  destroySession,
  hashPassword,
  hasAnyUser,
  MAX_USERNAME,
  passwordProblem,
  verifyPassword,
} from "@/lib/auth";
import { hasSecondFactor, startPendingLogin } from "@/lib/twofactor";
import {
  accountKey,
  clientKey,
  loginFailuresByAccount,
  loginFailuresByClient,
  secondFactorFailuresByUser,
  withHashSlot,
} from "@/lib/throttle";

const TOO_MANY = "Too many failed sign-ins. Wait 15 minutes and try again.";
const BUSY = "The server is busy. Try again in a moment.";

export async function login(
  formData: FormData
): Promise<{ error: string } | void> {
  const username = String(formData.get("username") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!username || !password) return { error: "Please fill in both fields." };
  if (password.length > 1024) return { error: "Wrong username or password." };

  const client = await clientKey();
  const account = accountKey(username);
  if (loginFailuresByClient.blocked(client) || loginFailuresByAccount.blocked(account))
    return { error: TOO_MANY };
  // Counted before the (slow) check and taken back on success, so a burst of
  // parallel attempts cannot slip past the limit while the first ones hash.
  loginFailuresByClient.fail(client);
  loginFailuresByAccount.fail(account);

  const user = db
    .select()
    .from(schema.users)
    .where(eq(schema.users.username, username))
    .all()[0];
  // Verify against a dummy hash when the user doesn't exist so response
  // timing doesn't reveal which usernames are valid.
  const hash =
    user?.passwordHash ??
    "$2b$12$C6UzMDM.H6dfI/f/IKcEeO7ZBpTQIystVZKzYcOZYnQe8mVWq1Oy2";
  const ok = await withHashSlot(() => verifyPassword(password, hash));
  if (ok === null) {
    loginFailuresByClient.refund(client);
    loginFailuresByAccount.refund(account);
    return { error: BUSY };
  }
  if (!user || !ok) return { error: "Wrong username or password." };
  // Only this attempt is taken back for the client: clearing its failures
  // would let anyone with an account of their own guess others' passwords
  // without limit by signing in to theirs in between.
  loginFailuresByClient.refund(client);
  loginFailuresByAccount.reset(account);

  // Optional 2FA: only users who turned it on get the second step.
  if (hasSecondFactor(user.id)) {
    if (secondFactorFailuresByUser.blocked(String(user.id)))
      return { error: TOO_MANY };
    await startPendingLogin(user.id);
    redirect("/login/verify");
  }

  await createSession(user.id);
  redirect("/");
}

export async function logout() {
  await destroySession();
  redirect("/login");
}

const SETUP_DONE = "Setup has already been completed.";

export async function setupAdmin(
  formData: FormData
): Promise<{ error: string } | void> {
  if (hasAnyUser()) return { error: SETUP_DONE };

  const username = String(formData.get("username") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const confirm = String(formData.get("confirm") ?? "");
  if (!username || username.length < 3)
    return { error: "Username must be at least 3 characters." };
  if (username.length > MAX_USERNAME)
    return { error: `Username must be at most ${MAX_USERNAME} characters.` };
  const problem = passwordProblem(password);
  if (problem) return { error: problem };
  if (password !== confirm) return { error: "Passwords do not match." };

  // Hash first, then check-and-insert in one synchronous transaction, so two
  // concurrent first-run submissions cannot both create an admin.
  const passwordHash = await withHashSlot(() => hashPassword(password));
  if (passwordHash === null) return { error: BUSY };
  const userId = db.transaction((tx) => {
    if (tx.select({ id: schema.users.id }).from(schema.users).limit(1).all().length)
      return null;
    const res = tx
      .insert(schema.users)
      .values({ username, passwordHash, role: "admin", createdAt: new Date() })
      .run();
    return Number(res.lastInsertRowid);
  });
  if (userId === null) return { error: SETUP_DONE };
  await createSession(userId);
  redirect("/");
}
