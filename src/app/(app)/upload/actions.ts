"use server";

import { and, eq, gte, lte } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import {
  categorize,
  loadIgnoreRules,
  loadRules,
  normalizeMerchant,
  shouldIgnore,
} from "@/lib/categorize";

export type ImportRow = {
  date: string; // ISO YYYY-MM-DD
  merchant: string;
  amountCents: number;
};

export type ImportPayload = {
  provider: string;
  filename: string;
  rows: ImportRow[];
  saveMapping?: {
    dateCol: number;
    merchantCol: number;
    amountCol: number;
    dateFormat: string;
    expensesArePositive: boolean;
    decimalSep?: string;
  };
};

const MAX_ROWS = 10000;
/**
 * Categorizing is rows × rules string matching on the shared server. The
 * budget admits a full-size import at the per-user rule cap (2000) plus the
 * built-in rules.
 */
const MAX_MATCH_WORK = 25_000_000;
const ISO_DATE = /^(19|20)\d{2}-\d{2}-\d{2}$/;
/**
 * A billion in cents. Anything above is not an amount but, say, a card
 * number from the wrong column — and enough of those overflow SQLite's
 * 64-bit SUM(), which would break every page that shows a total.
 */
const MAX_CENTS = 100_000_000_000;

function isRealDate(iso: unknown): boolean {
  if (typeof iso !== "string" || !ISO_DATE.test(iso)) return false;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso;
}

/** Keep only the known, well-formed fields of a mapping to remember. */
function cleanMapping(m: ImportPayload["saveMapping"]): string | null {
  if (!m || typeof m !== "object") return null;
  const cols = [m.dateCol, m.merchantCol, m.amountCol];
  if (!cols.every((c) => Number.isInteger(c) && c >= 0 && c < 1000)) return null;
  if (!["DMY", "MDY", "YMD"].includes(m.dateFormat)) return null;
  return JSON.stringify({
    dateCol: m.dateCol,
    merchantCol: m.merchantCol,
    amountCol: m.amountCol,
    dateFormat: m.dateFormat,
    expensesArePositive: !!m.expensesArePositive,
    decimalSep: m.decimalSep === "," || m.decimalSep === "." ? m.decimalSep : undefined,
  });
}

export async function importTransactions(payload: ImportPayload): Promise<
  | {
      ok: true;
      statementId: number;
      imported: number;
      categorized: number;
      duplicates: number;
    }
  | { ok: false; error: string }
> {
  const user = await requireUser();

  const provider =
    String(payload.provider ?? "").trim().slice(0, 100) || "Unknown provider";
  const filename = String(payload.filename ?? "").trim() || "statement.csv";
  const rows = Array.isArray(payload.rows) ? payload.rows : [];
  if (rows.length === 0) return { ok: false, error: "No valid rows to import." };
  if (rows.length > MAX_ROWS)
    return { ok: false, error: `Too many rows (max ${MAX_ROWS}).` };

  for (const row of rows) {
    if (
      !row ||
      !isRealDate(row.date) ||
      typeof row.merchant !== "string" ||
      !Number.isInteger(row.amountCents)
    ) {
      return { ok: false, error: "Import contains malformed rows." };
    }
    if (Math.abs(row.amountCents) > MAX_CENTS)
      return {
        ok: false,
        error: "Some amounts are impossibly large. Check that the right column is selected as the amount.",
      };
  }

  const rules = loadRules(user.id);
  if (rows.length * rules.length > MAX_MATCH_WORK)
    return {
      ok: false,
      error: "Too many category rules for an import this large. Split the file into smaller parts.",
    };
  const ignoreRules = loadIgnoreRules(user.id);
  let categorized = 0;
  // Statements repeat the same merchants; match each one only once.
  const categoryOf = new Map<string, number | null>();

  const values = rows.map((row) => {
    const merchant = row.merchant.trim().slice(0, 300) || "(no description)";
    const merchantNorm = normalizeMerchant(merchant);
    let categoryId = categoryOf.get(merchantNorm);
    if (categoryId === undefined) {
      categoryId = categorize(merchantNorm, rules);
      categoryOf.set(merchantNorm, categoryId);
    }
    if (categoryId != null) categorized++;
    return {
      userId: user.id,
      date: row.date,
      merchant,
      merchantNorm,
      amountCents: row.amountCents,
      categoryId,
      ignored: shouldIgnore(merchantNorm, ignoreRules),
    };
  });
  const duplicates = countDuplicates(user.id, values);

  const mappingJson = cleanMapping(payload.saveMapping);

  // One transaction: a failure leaves no half-imported statement behind, and
  // the disk is synced once instead of once per chunk.
  const statementId = db.transaction(() => {
    const statementRes = db
      .insert(schema.statements)
      .values({
        userId: user.id,
        provider,
        filename: filename.slice(0, 200),
        uploadedAt: new Date(),
      })
      .run();
    const id = Number(statementRes.lastInsertRowid);

    // Chunked inserts to stay under SQLite's bound-parameter limit.
    for (let i = 0; i < values.length; i += 200) {
      db.insert(schema.transactions)
        .values(values.slice(i, i + 200).map((v) => ({ ...v, statementId: id })))
        .run();
    }

    if (mappingJson) {
      const res = db
        .update(schema.providerMappings)
        .set({ mapping: mappingJson })
        .where(
          and(
            eq(schema.providerMappings.userId, user.id),
            eq(schema.providerMappings.name, provider)
          )
        )
        .run();
      if (res.changes === 0) {
        db.insert(schema.providerMappings)
          .values({
            userId: user.id,
            name: provider,
            mapping: mappingJson,
            createdAt: new Date(),
          })
          .run();
      }
    }
    return id;
  });

  revalidatePath("/");
  revalidatePath("/transactions");
  revalidatePath("/upload");
  return {
    ok: true,
    statementId,
    imported: values.length,
    categorized,
    duplicates,
  };
}

/**
 * How many of these rows already exist for this user (same date, merchant and
 * amount). Statements from consecutive exports usually overlap, so importing
 * one twice would quietly double the totals.
 *
 * This only warns — nothing is dropped, because two genuinely separate charges
 * of the same amount at the same merchant on one day look identical here.
 * Must be called before the rows are inserted, or it matches them against
 * themselves. Counts are consumed so three existing rows never flag four
 * incoming ones.
 */
function countDuplicates(
  userId: number,
  values: { date: string; merchantNorm: string; amountCents: number }[]
): number {
  if (values.length === 0) return 0;
  let minDate = values[0].date;
  let maxDate = values[0].date;
  for (const v of values) {
    if (v.date < minDate) minDate = v.date;
    if (v.date > maxDate) maxDate = v.date;
  }

  const key = (v: { date: string; merchantNorm: string; amountCents: number }) =>
    `${v.date}|${v.merchantNorm}|${v.amountCents}`;
  const existing = new Map<string, number>();
  const rows = db
    .select({
      date: schema.transactions.date,
      merchantNorm: schema.transactions.merchantNorm,
      amountCents: schema.transactions.amountCents,
    })
    .from(schema.transactions)
    .where(
      and(
        eq(schema.transactions.userId, userId),
        gte(schema.transactions.date, minDate),
        lte(schema.transactions.date, maxDate)
      )
    )
    .all();
  for (const row of rows) existing.set(key(row), (existing.get(key(row)) ?? 0) + 1);

  let duplicates = 0;
  for (const v of values) {
    const k = key(v);
    const left = existing.get(k) ?? 0;
    if (left > 0) {
      duplicates++;
      existing.set(k, left - 1);
    }
  }
  return duplicates;
}

export async function deleteStatement(formData: FormData) {
  const user = await requireUser();
  const id = Number(formData.get("id"));
  if (!Number.isInteger(id)) return;
  db.delete(schema.statements)
    .where(
      and(eq(schema.statements.id, id), eq(schema.statements.userId, user.id))
    )
    .run();
  revalidatePath("/");
  revalidatePath("/transactions");
  revalidatePath("/upload");
}
