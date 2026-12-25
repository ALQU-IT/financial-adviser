"use server";

import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/lib/db";
import { requireUser } from "@/lib/auth";

/** Most category rules one user can store (see importTransactions). */
const MAX_USER_RULES = 2000;

/**
 * Set the category of a transaction and of every other transaction of the
 * same merchant, and store a user rule so future imports follow it too.
 * Applies to already-categorized rows as well: a merchant's transactions
 * should never end up split across categories because some of them were
 * auto-categorized earlier.
 */
export async function setCategory(
  txId: number,
  categoryId: number | null
): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (!Number.isInteger(txId)) return { ok: false };

  const tx = db
    .select()
    .from(schema.transactions)
    .where(
      and(
        eq(schema.transactions.id, txId),
        eq(schema.transactions.userId, user.id)
      )
    )
    .all()[0];
  if (!tx) return { ok: false };

  if (categoryId != null) {
    const category = db
      .select({ id: schema.categories.id })
      .from(schema.categories)
      .where(eq(schema.categories.id, categoryId))
      .all()[0];
    if (!category) return { ok: false };
  }

  // One transaction: all or nothing, and one disk sync instead of four.
  db.transaction(() => {
    // Replace any existing user rule for this merchant.
    db.delete(schema.rules)
      .where(
        and(
          eq(schema.rules.userId, user.id),
          eq(schema.rules.pattern, tx.merchantNorm)
        )
      )
      .run();
    // Rules are matched against every imported row, so their number is capped
    // to keep imports fast. At the cap the transactions still change; only no
    // new rule is remembered for future imports.
    const ruleCount =
      db
        .select({ c: sql<number>`count(*)` })
        .from(schema.rules)
        .where(eq(schema.rules.userId, user.id))
        .all()[0]?.c ?? 0;
    if (categoryId != null && ruleCount < MAX_USER_RULES) {
      db.insert(schema.rules)
        .values({
          pattern: tx.merchantNorm,
          categoryId,
          source: "user",
          userId: user.id,
        })
        .run();
    }

    // Picking a category on an ignored merchant means "count it" again.
    if (tx.ignored) saveIgnoreChoice(user.id, tx.merchantNorm, false);

    // This row and every other one of the merchant, whatever their category.
    db.update(schema.transactions)
      .set({ categoryId, ignored: false })
      .where(
        and(
          eq(schema.transactions.userId, user.id),
          eq(schema.transactions.merchantNorm, tx.merchantNorm)
        )
      )
      .run();
  });

  revalidatePath("/");
  revalidatePath("/transactions");
  return { ok: true };
}

/** Remember the user's ignore/count choice for a merchant (overrides auto). */
function saveIgnoreChoice(userId: number, merchantNorm: string, ignored: boolean) {
  db.insert(schema.ignoreRules)
    .values({ userId, pattern: merchantNorm, ignored })
    .onConflictDoUpdate({
      target: [schema.ignoreRules.userId, schema.ignoreRules.pattern],
      set: { ignored },
    })
    .run();
}

/**
 * Ignore (or count again) a transaction and every other one of the same
 * merchant — e.g. paying the card bill, which is neither spending nor
 * income. Ignored rows stay listed but are left out of all totals; future
 * imports of the merchant follow the choice.
 */
export async function setIgnored(
  txId: number,
  ignored: boolean
): Promise<{ ok: boolean }> {
  const user = await requireUser();
  if (!Number.isInteger(txId)) return { ok: false };
  const tx = db
    .select({ merchantNorm: schema.transactions.merchantNorm })
    .from(schema.transactions)
    .where(
      and(
        eq(schema.transactions.id, txId),
        eq(schema.transactions.userId, user.id)
      )
    )
    .all()[0];
  if (!tx) return { ok: false };

  db.transaction(() => {
    saveIgnoreChoice(user.id, tx.merchantNorm, !!ignored);
    db.update(schema.transactions)
      .set({ ignored: !!ignored })
      .where(
        and(
          eq(schema.transactions.userId, user.id),
          eq(schema.transactions.merchantNorm, tx.merchantNorm)
        )
      )
      .run();
  });

  revalidatePath("/");
  revalidatePath("/transactions");
  revalidatePath("/upload");
  return { ok: true };
}
