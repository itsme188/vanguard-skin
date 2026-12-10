/**
 * Restore the statement holdings rows of matured bonds that the old
 * `purgeMaturedBondHoldings` deleted (docs/DECISIONS.md 2026-12-08,
 * "Matured-bond purge deleted statement history").
 *
 * The purge ran after every import and sync from 2026-05-12 and deleted every
 * holdings row of a bond past maturity, statement rows included. The purge no
 * longer touches statement rows; this puts the lost ones back.
 *
 * Sources (statement evidence only, never synthesized):
 *   - archived canonical holdings CSVs, re-parsed by today's canonical parser,
 *     each tied to the import batch that originally imported it (the batch's
 *     filename must equal the file's basename);
 *   - a donor database from before the purge (an older backup), whose
 *     statement-sourced rows are copied with their own key and batch.
 * A candidate is restored only when:
 *   - its security is, in the TARGET database, a bond with a maturity date
 *     before the Eastern today (the purge's own test);
 *   - its source key is statement-sourced (`statementSourcedHoldingSql`);
 *   - its import batch exists in the target with the same filename;
 *   - the target has no row with that source key, and any row on the same
 *     (account, security, date) is one a statement may overwrite (live or
 *     tombstone, `statementOverwritableHoldingSql`): the importer's own rule.
 * The row goes back with its original source key and batch id, so an undo of
 * that batch removes it exactly as before.
 */
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { parseCanonicalCsv } from "@/lib/import/parsers/canonical-csv";
import {
  statementOverwritableHoldingSql,
  statementSourcedHoldingSql,
} from "@/lib/db/holding-sources";
import { todayET } from "@/lib/calendar/date-utils";

export interface CsvSource {
  batchId: number;
  /** Absolute path of the archived canonical holdings CSV. */
  path: string;
}

export interface RestoreCandidate {
  origin: "csv" | "donor";
  accountName: string;
  symbol: string;
  asOfDate: string;
  quantity: number;
  costBasis: number | null;
  sourceKey: string;
  batchId: number;
}

export type RestoreSkipReason =
  | "already_present"
  | "not_matured_bond"
  | "not_statement_key"
  | "unknown_account_or_security"
  | "batch_missing_or_renamed"
  | "blocked_by_statement_row";

export interface RestorePlanItem extends RestoreCandidate {
  accountId: number;
  securityId: number;
}

export interface MaturedBondRestorePlan {
  today: string;
  candidates: number;
  /** Candidates merged by source key (a CSV and the donor naming the same row count once). */
  distinct: number;
  skipped: Record<RestoreSkipReason, number>;
  items: RestorePlanItem[];
  /** Matured bonds in the target with no holdings row at all, after the plan applies. */
  maturedBondsStillWithoutRows: number;
}

function isStatementKey(db: Database.Database, key: string): boolean {
  const row = db
    .prepare(`SELECT ${statementSourcedHoldingSql("@k")} AS ok`)
    .get({ k: key }) as { ok: number };
  return row.ok === 1;
}

/** Statement rows in each CSV whose security, in the target, is a matured bond. */
export function readCsvCandidates(db: Database.Database, sources: CsvSource[], today: string): RestoreCandidate[] {
  const out: RestoreCandidate[] = [];
  for (const src of sources) {
    if (!path.isAbsolute(src.path)) throw new Error("CSV source paths must be absolute");
    const filename = path.basename(src.path);
    const parsed = parseCanonicalCsv(fs.readFileSync(src.path, "utf8"), filename);
    for (const h of parsed.holdings) {
      if (!maturedBondSymbol(db, h.symbol, today)) continue;
      out.push({
        origin: "csv",
        accountName: h.accountName,
        symbol: h.symbol,
        asOfDate: h.asOfDate,
        quantity: h.quantity,
        costBasis: h.costBasis ?? null,
        sourceKey: h.sourceKey,
        batchId: src.batchId,
      });
    }
  }
  return out;
}

/** Statement-sourced holdings rows of matured bonds in an older backup. */
export function readDonorCandidates(
  donor: Database.Database,
  target: Database.Database,
  today: string,
): RestoreCandidate[] {
  const rows = donor
    .prepare(
      `SELECT a.name AS accountName, s.symbol, h.as_of_date AS asOfDate, h.quantity,
              h.cost_basis AS costBasis, h.source_key AS sourceKey, h.import_batch_id AS batchId,
              b.filename AS donorFilename
         FROM holdings h
         JOIN accounts a ON a.id = h.account_id
         JOIN securities s ON s.id = h.security_id
         LEFT JOIN import_batches b ON b.id = h.import_batch_id
        WHERE h.source_key IS NOT NULL AND ${statementSourcedHoldingSql("h.source_key")}`,
    )
    .all() as Array<RestoreCandidate & { donorFilename: string | null }>;
  const out: RestoreCandidate[] = [];
  for (const r of rows) {
    if (!maturedBondSymbol(target, r.symbol, today)) continue;
    // A donor batch id is only meaningful when the target's batch has the same file.
    const targetBatch = target
      .prepare("SELECT filename FROM import_batches WHERE id = ?")
      .get(r.batchId) as { filename: string } | undefined;
    out.push({
      origin: "donor",
      accountName: r.accountName,
      symbol: r.symbol,
      asOfDate: r.asOfDate,
      quantity: r.quantity,
      costBasis: r.costBasis,
      sourceKey: r.sourceKey,
      batchId: targetBatch && targetBatch.filename === r.donorFilename ? r.batchId : -1,
    });
  }
  return out;
}

function maturedBondSymbol(db: Database.Database, symbol: string, today: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 FROM securities
        WHERE symbol = ? AND LOWER(security_type) = 'bond'
          AND maturity_date IS NOT NULL AND date(maturity_date) < date(?)`,
    )
    .get(symbol, today);
  return row != null;
}

export function planMaturedBondRestore(
  db: Database.Database,
  candidates: RestoreCandidate[],
  opts: { today?: string; csvSources?: CsvSource[] } = {},
): MaturedBondRestorePlan {
  const today = opts.today ?? todayET();
  const skipped: Record<RestoreSkipReason, number> = {
    already_present: 0,
    not_matured_bond: 0,
    not_statement_key: 0,
    unknown_account_or_security: 0,
    batch_missing_or_renamed: 0,
    blocked_by_statement_row: 0,
  };
  const batchFile = db.prepare("SELECT filename FROM import_batches WHERE id = ?");
  const csvFileByBatch = new Map((opts.csvSources ?? []).map((s) => [s.batchId, path.basename(s.path)]));

  // One candidate per source key; a CSV and the donor must agree when both name it.
  const byKey = new Map<string, RestoreCandidate>();
  for (const c of candidates) {
    const seen = byKey.get(c.sourceKey);
    if (!seen) byKey.set(c.sourceKey, c);
    else if (seen.quantity !== c.quantity || (seen.costBasis ?? null) !== (c.costBasis ?? null)) {
      throw new Error(`Sources disagree on one statement row (key index ${byKey.size}); resolve before restoring`);
    }
  }

  const items: RestorePlanItem[] = [];
  for (const c of byKey.values()) {
    const acct = db.prepare("SELECT id FROM accounts WHERE name = ?").get(c.accountName) as { id: number } | undefined;
    const sec = db.prepare("SELECT id FROM securities WHERE symbol = ?").get(c.symbol) as { id: number } | undefined;
    if (!acct || !sec) { skipped.unknown_account_or_security++; continue; }
    if (db.prepare("SELECT 1 FROM holdings WHERE source_key = ?").get(c.sourceKey)) { skipped.already_present++; continue; }
    if (!maturedBondSymbol(db, c.symbol, today)) { skipped.not_matured_bond++; continue; }
    if (!isStatementKey(db, c.sourceKey)) { skipped.not_statement_key++; continue; }
    const batch = batchFile.get(c.batchId) as { filename: string } | undefined;
    const expectedFile = c.origin === "csv" ? csvFileByBatch.get(c.batchId) : batch?.filename;
    if (!batch || batch.filename !== expectedFile) { skipped.batch_missing_or_renamed++; continue; }
    const sameDay = db
      .prepare(
        `SELECT source_key FROM holdings AS holdings
          WHERE account_id = ? AND security_id = ? AND as_of_date = ?`,
      )
      .get(acct.id, sec.id, c.asOfDate) as { source_key: string | null } | undefined;
    if (sameDay) {
      const overwritable = db
        .prepare(`SELECT ${statementOverwritableHoldingSql("@k")} AS ok`)
        .get({ k: sameDay.source_key ?? "" }) as { ok: number };
      if (overwritable.ok !== 1) { skipped.blocked_by_statement_row++; continue; }
    }
    items.push({ ...c, accountId: acct.id, securityId: sec.id });
  }

  const stillEmpty = db
    .prepare(
      `SELECT s.id FROM securities s
        WHERE LOWER(s.security_type) = 'bond' AND s.maturity_date IS NOT NULL
          AND date(s.maturity_date) < date(?)
          AND NOT EXISTS (SELECT 1 FROM holdings h WHERE h.security_id = s.id)`,
    )
    .all(today) as Array<{ id: number }>;
  const restoredIds = new Set(items.map((i) => i.securityId));
  return {
    today,
    candidates: candidates.length,
    distinct: byKey.size,
    skipped,
    items,
    maturedBondsStillWithoutRows: stillEmpty.filter((r) => !restoredIds.has(r.id)).length,
  };
}

/** Inserts the planned rows in one transaction with the importer's conflict rule. */
export function applyMaturedBondRestore(
  db: Database.Database,
  plan: MaturedBondRestorePlan,
): { inserted: number; unchanged: number } {
  const insert = db.prepare(`
    INSERT INTO holdings
      (account_id, security_id, quantity, cost_basis, as_of_date, import_batch_id, source_key)
    VALUES (@accountId, @securityId, @quantity, @costBasis, @asOfDate, @batchId, @sourceKey)
    ON CONFLICT(account_id, security_id, as_of_date) DO UPDATE SET
      quantity = excluded.quantity,
      cost_basis = excluded.cost_basis,
      import_batch_id = excluded.import_batch_id,
      source_key = excluded.source_key
    WHERE ${statementOverwritableHoldingSql()}
  `);
  return db.transaction(() => {
    let inserted = 0;
    let unchanged = 0;
    for (const item of plan.items) {
      const res = insert.run(item);
      if (res.changes === 1) inserted++;
      else unchanged++;
    }
    return { inserted, unchanged };
  })();
}

/** Counts only, no symbols or figures. */
export function formatMaturedBondRestoreReport(plan: MaturedBondRestorePlan, opts: { list?: boolean } = {}): string[] {
  const byDate: Record<string, number> = {};
  for (const i of plan.items) byDate[i.asOfDate] = (byDate[i.asOfDate] ?? 0) + 1;
  const lines = [
    `today (Eastern): ${plan.today}`,
    `candidate rows read: ${plan.candidates} (distinct statement rows: ${plan.distinct})`,
    `to restore: ${plan.items.length}`,
    ...Object.keys(byDate).sort().map((d) => `  as of ${d}: ${byDate[d]}`),
    "skipped:",
    ...Object.entries(plan.skipped).map(([k, n]) => `  ${k}: ${n}`),
    `matured bonds still with no holdings row after restore: ${plan.maturedBondsStillWithoutRows}`,
  ];
  if (opts.list) lines.push(`batches: ${[...new Set(plan.items.map((i) => i.batchId))].sort((a, b) => a - b).join(",")}`);
  return lines;
}
