/**
 * Re-date stored IBKR Trades rows on the trade date IBKR books them on
 * (plan 2026-11-27, D8 and D9).
 *
 * Rows imported before the trade-date rule carry the broker's CLOCK date. A
 * US-stock fill stamped 20:00 Eastern or later, or on a closed day, belongs to
 * the next trading day. The only evidence used is the original statement,
 * re-parsed by today's parser:
 *   - a stored row is matched by (import_batch_id, source_key), then its
 *     symbol, quantity and amount must agree with the statement row;
 *   - it is re-dated only when its stored trade_date equals the parsed clock
 *     date (the date in the execution-time line) and the parser rolled it;
 *   - the execution-time note line is added on a re-dated row, and on a row
 *     with no usable time (no line and no direction-note time); ruling R-T4a.
 * Anything the statement does not explain is listed with a reason and left
 * alone. Saved trade reviews are listed, never rewritten.
 *
 * The plan reads only. The apply re-checks every planned row inside one
 * transaction and refuses the whole apply on any difference; it writes
 * `trade_date` and `notes` only and bumps `tax_input_generation` once, only
 * when a row changed. It never recomputes lots: that is a separate, rehearsed
 * step.
 */
import type Database from "better-sqlite3";
import type { ParsedTransaction } from "@/lib/import/types";
import { ibkrExecutionTimeNote, readIbkrExecutionTime } from "@/lib/import/ibkr-trade-direction";
import {
  parseExecutionStamp,
  TRADE_DATE_ROLLOVER_ET,
  tradeDateOfExecution,
} from "@/lib/calendar/trade-date-rollover";
import { isMarketClosed } from "@/lib/calendar/market-holidays";
import { bumpTaxInputGeneration } from "@/lib/compute/tax-convention";

export type IbkrTradeDateUnexplainedReason =
  | "no_statement_row"
  | "date_mismatch"
  | "out_of_scope"
  | "calendar_not_covered"
  /**
   * The statement row's Date/Time cell could not be read, so the parser kept
   * the printed date without checking the trade-date rule (it warns "the
   * execution time could not be read"). The stored date agrees with the
   * statement, but nothing proves it is the trade date: listed for review.
   */
  | "unreadable_stamp";

export interface IbkrTradeDateRepairStatement {
  batchId: number;
  /** The batch's `import_batches.filename`; the planner refuses a mismatch. */
  filename: string;
  parsed: ParsedTransaction[];
}

export interface IbkrTradeDateChange {
  id: number;
  batchId: number;
  sourceKey: string;
  /** Stored values, re-checked exactly at apply. */
  symbol: string;
  quantity: number;
  amount: number;
  /** Stored trade_date (the clock date for a re-dated row). */
  from: string;
  /** Trade date from the statement; equals `from` for a notes-only change. */
  to: string;
  notesBefore: string | null;
  notesAfter: string;
  crossesMonth: boolean;
}

export interface IbkrTradeDateRepairPlan {
  changes: IbkrTradeDateChange[];
  unexplained: Array<{ id: number; reason: IbkrTradeDateUnexplainedReason }>;
  /** trade_roundtrips ids on a re-dated row's account, security and old date. Listed only. */
  affectedRoundTrips: number[];
  /**
   * Stored `ibkr:trade:` rows whose import batch the manifest does not name
   * (a null batch id is a row with no batch). They are left alone; the count
   * is printed so a forgotten statement never looks like a clean run.
   */
  outsideManifest: { rows: number; batchIds: Array<number | null> };
}

export const IBKR_TRADE_DATE_UNEXPLAINED_REASONS: IbkrTradeDateUnexplainedReason[] = [
  "no_statement_row",
  "date_mismatch",
  "out_of_scope",
  "calendar_not_covered",
  "unreadable_stamp",
];

interface StoredRow {
  id: number;
  import_batch_id: number;
  source_key: string;
  account_id: number;
  security_id: number | null;
  symbol: string | null;
  quantity: number | null;
  amount: number | null;
  trade_date: string;
  notes: string | null;
}

const TRADE_KEY_PREFIX = "ibkr:trade:";

const STORED_ROW_SQL = `SELECT t.id, t.import_batch_id, t.source_key, t.account_id, t.security_id,
    s.symbol, t.quantity, t.amount, t.trade_date, t.notes
  FROM transactions t LEFT JOIN securities s ON s.id = t.security_id`;

/** Same tolerances as the direction backfill's match (lib/mutations/ibkr-trade-direction.ts). */
function sameFill(row: StoredRow, tx: ParsedTransaction): boolean {
  return (
    row.symbol != null && row.symbol === tx.symbol &&
    row.quantity != null && tx.quantity != null && Math.abs(row.quantity - tx.quantity) <= 1e-8 &&
    row.amount != null && tx.amount != null && Math.abs(row.amount - tx.amount) <= 0.005
  );
}

/** The clock says the fill rolls (20:00 Eastern or later, or a closed day). */
function clockWouldRoll(stamp: string): boolean {
  const parsed = parseExecutionStamp(stamp);
  if (!parsed) return false;
  return parsed.time.slice(0, 5) >= TRADE_DATE_ROLLOVER_ET || isMarketClosed(parsed.date);
}

/**
 * Why the parser kept the clock date on a fill the clock says rolls. The
 * parser checks scope first (asset category, currency, statement time zone),
 * then the holiday calendar. An option is never in scope. When the rule itself
 * would roll the stamp, the parser can only have kept the date for scope. When
 * the calendar does not cover the roll, a non-option row is reported as
 * calendar_not_covered (a non-USD stock in an uncovered year would be scope
 * in the parser's warning; either way the row is left alone).
 */
function keptClockReason(tx: ParsedTransaction, stamp: string): "out_of_scope" | "calendar_not_covered" {
  const isOption = tx.type !== "BUY" && tx.type !== "SELL";
  if (isOption) return "out_of_scope";
  const rule = tradeDateOfExecution(stamp);
  return "refused" in rule && rule.refused === "calendar_not_covered" ? "calendar_not_covered" : "out_of_scope";
}

export function planIbkrTradeDateRepair(
  db: Database.Database,
  statements: Array<{ batchId: number; filename: string; parsed: ParsedTransaction[] }>,
): IbkrTradeDateRepairPlan {
  const seenBatches = new Set<number>();
  const changes: IbkrTradeDateChange[] = [];
  const unexplained: IbkrTradeDateRepairPlan["unexplained"] = [];
  const redated: StoredRow[] = [];

  const batchFilename = db.prepare("SELECT filename FROM import_batches WHERE id = ?");
  const storedRows = db.prepare(
    `${STORED_ROW_SQL} WHERE t.import_batch_id = ? AND t.source_key LIKE '${TRADE_KEY_PREFIX}%' ORDER BY t.id`,
  );

  for (const statement of statements) {
    if (seenBatches.has(statement.batchId)) throw new Error(`Batch ${statement.batchId} is listed twice`);
    seenBatches.add(statement.batchId);
    const batch = batchFilename.get(statement.batchId) as { filename: string } | undefined;
    if (batch?.filename !== statement.filename) {
      throw new Error(`Batch ${statement.batchId} filename does not match the statement`);
    }

    const byKey = new Map<string, ParsedTransaction>();
    for (const tx of statement.parsed) {
      if (tx.sourceKey.startsWith(TRADE_KEY_PREFIX)) byKey.set(tx.sourceKey, tx);
    }

    for (const row of storedRows.all(statement.batchId) as StoredRow[]) {
      const tx = byKey.get(row.source_key);
      if (!tx || !sameFill(row, tx)) {
        unexplained.push({ id: row.id, reason: "no_statement_row" });
        continue;
      }
      const stamp = readIbkrExecutionTime(tx.notes);
      const clockDate = stamp?.slice(0, 10) ?? null;
      const accepted = row.trade_date === tx.tradeDate || (clockDate != null && row.trade_date === clockDate);
      if (!accepted) {
        unexplained.push({ id: row.id, reason: "date_mismatch" });
        continue;
      }
      // No readable stamp: the parser kept the printed date unchecked.
      if (stamp == null || clockDate == null) {
        unexplained.push({ id: row.id, reason: "unreadable_stamp" });
        continue;
      }

      const rolled = tx.tradeDate !== clockDate;
      if (!rolled && clockWouldRoll(stamp)) {
        unexplained.push({ id: row.id, reason: keptClockReason(tx, stamp) });
        continue;
      }
      // Stored evidence of a different execution time is not this fill's.
      const storedStamp = readIbkrExecutionTime(row.notes);
      if (storedStamp != null && storedStamp !== stamp) {
        unexplained.push({ id: row.id, reason: "date_mismatch" });
        continue;
      }

      const to = tx.tradeDate;
      // Ruling R-T4a: the execution-time line is written only on a re-dated
      // row, or on a row with no usable time at all. A row that keeps its date
      // and already has a time (the line, or a direction note's time, which
      // readIbkrExecutionTime falls back to) is left untouched: the line would
      // add nothing and the repair touches the fewest rows.
      if (to === row.trade_date && storedStamp != null) continue;
      const line = ibkrExecutionTimeNote(stamp);
      if (!line) continue;
      const hasLine = (row.notes ?? "").split("\n").includes(line);
      const notesAfter = hasLine ? (row.notes ?? "") : [line, row.notes].filter((n): n is string => !!n).join("\n");
      if (to === row.trade_date && hasLine) continue;

      changes.push({
        id: row.id,
        batchId: row.import_batch_id,
        sourceKey: row.source_key,
        symbol: row.symbol as string,
        quantity: row.quantity as number,
        amount: row.amount as number,
        from: row.trade_date,
        to,
        notesBefore: row.notes,
        notesAfter,
        crossesMonth: row.trade_date.slice(0, 7) !== to.slice(0, 7),
      });
      if (to !== row.trade_date) redated.push(row);
    }
  }

  const trips = new Set<number>();
  const tripQuery = db.prepare(
    `SELECT id FROM trade_roundtrips
      WHERE account_id = ? AND security_id = ?
        AND (entry_date = ? OR exit_date = ? OR sale_transaction_id = ?)`,
  );
  for (const row of redated) {
    for (const trip of tripQuery.all(row.account_id, row.security_id, row.trade_date, row.trade_date, row.id) as {
      id: number;
    }[]) {
      trips.add(trip.id);
    }
  }

  const outside = db
    .prepare(
      `SELECT import_batch_id AS batchId, COUNT(*) AS n FROM transactions
        WHERE source_key LIKE '${TRADE_KEY_PREFIX}%' GROUP BY import_batch_id`,
    )
    .all() as Array<{ batchId: number | null; n: number }>;
  const unnamed = outside.filter((b) => b.batchId == null || !seenBatches.has(b.batchId));

  return {
    changes,
    unexplained,
    affectedRoundTrips: [...trips].sort((a, b) => a - b),
    outsideManifest: {
      rows: unnamed.reduce((sum, b) => sum + b.n, 0),
      // A row with no batch (null) is listed first.
      batchIds: unnamed
        .map((b) => b.batchId)
        .sort((a, b) => (a == null ? -1 : b == null ? 1 : a - b)),
    },
  };
}

/**
 * The dry-run report, one line per entry. Counts only, unless `list` is set:
 * then each count is followed by the ids behind it (transaction ids per
 * reason, round-trip ids, batch ids). Never a symbol, date or amount.
 */
export function formatIbkrTradeDateRepairReport(
  plan: IbkrTradeDateRepairPlan,
  options: { statements: number; list: boolean },
): string[] {
  const ids = (values: Array<number | null>) =>
    `  ${values.length === 0 ? "ids: none" : `ids: ${values.join(", ")}`}`;
  const lines: string[] = [];
  const redated = plan.changes.filter((c) => c.from !== c.to).length;
  lines.push(`statements: ${options.statements}`);
  lines.push(
    `changes: ${plan.changes.length} (re-dated ${redated}, execution-time line only ${plan.changes.length - redated})`,
  );
  lines.push(`month-crossers: ${plan.changes.filter((c) => c.crossesMonth).length}`);
  for (const reason of IBKR_TRADE_DATE_UNEXPLAINED_REASONS) {
    const rows = plan.unexplained.filter((u) => u.reason === reason).map((u) => u.id);
    lines.push(`unexplained ${reason}: ${rows.length}`);
    if (options.list) lines.push(ids(rows));
  }
  lines.push(`affected saved round trips (listed, not rewritten): ${plan.affectedRoundTrips.length}`);
  if (options.list) lines.push(ids(plan.affectedRoundTrips));
  lines.push(`ibkr:trade: rows in batches the manifest does not name: ${plan.outsideManifest.rows}`);
  if (options.list) {
    const batches = plan.outsideManifest.batchIds.map((b) => (b == null ? "(no batch)" : String(b)));
    lines.push(`  batch ids: ${batches.length === 0 ? "none" : batches.join(", ")}`);
  }
  return lines;
}

export function applyIbkrTradeDateRepair(
  db: Database.Database,
  plan: IbkrTradeDateRepairPlan,
): { updated: number; taxInputGeneration: number | null } {
  return db.transaction(() => {
    const ids = new Set<number>();
    const select = db.prepare(`${STORED_ROW_SQL} WHERE t.id = ?`);
    // Check every planned row before the first write.
    for (const change of plan.changes) {
      if (ids.has(change.id)) throw new Error(`Row ${change.id} is planned twice; nothing was written`);
      ids.add(change.id);
      const row = select.get(change.id) as StoredRow | undefined;
      if (
        !row ||
        row.import_batch_id !== change.batchId ||
        row.source_key !== change.sourceKey ||
        row.symbol !== change.symbol ||
        row.quantity !== change.quantity ||
        row.amount !== change.amount ||
        row.trade_date !== change.from ||
        row.notes !== change.notesBefore
      ) {
        throw new Error(`Row ${change.id} changed since the plan was made; nothing was written`);
      }
    }
    const update = db.prepare("UPDATE transactions SET trade_date = ?, notes = ? WHERE id = ?");
    let updated = 0;
    for (const change of plan.changes) {
      updated += update.run(change.to, change.notesAfter, change.id).changes;
    }
    const taxInputGeneration = updated > 0 ? bumpTaxInputGeneration(db) : null;
    return { updated, taxInputGeneration };
  })();
}
