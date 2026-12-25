"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/lib/db";
import { hashPassword, MAX_USERNAME, passwordProblem, requireUser } from "@/lib/auth";
import { resetTwoFactor } from "@/lib/twofactor";

export async function createUser(
  formData: FormData
): Promise<{ error: string } | void> {
  const admin = await requireUser();
  if (admin.role !== "admin") return { error: "Not allowed." };

  const username = String(formData.get("username") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  if (!username || username.length < 3)
    return { error: "Username must be at least 3 characters." };
  if (username.length > MAX_USERNAME)
    return { error: `Username must be at most ${MAX_USERNAME} characters.` };
  const problem = passwordProblem(password);
  if (problem) return { error: problem };

  const exists = db
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.username, username))
    .all()[0];
  if (exists) return { error: "This username is taken." };

  const res = db
    .insert(schema.users)
    .values({
      username,
      passwordHash: await hashPassword(password),
      role: "user",
      createdAt: new Date(),
    })
    .onConflictDoNothing()
    .run();
  // Double submit: the name was taken while the password was being hashed.
  if (res.changes === 0) return { error: "This username is taken." };
  revalidatePath("/users");
}

export async function deleteUser(formData: FormData) {
  const admin = await requireUser();
  if (admin.role !== "admin") return;
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id === admin.id) return;
  db.delete(schema.users).where(eq(schema.users.id, id)).run();
  revalidatePath("/users");
}

/** Admin: clear another user's second factors (lost phone and codes). */
export async function resetUserTwoFactor(formData: FormData) {
  const admin = await requireUser();
  if (admin.role !== "admin") return;
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id) || id === admin.id) return;
  resetTwoFactor(id);
  revalidatePath("/users");
}
