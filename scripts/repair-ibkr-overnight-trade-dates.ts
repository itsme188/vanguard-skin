/**
 * Re-date stored IBKR Trades rows on IBKR's trade date (plan 2026-11-27, D8/D9).
 *
 * A US-stock fill stamped 20:00 Eastern or later, or on a closed day, belongs
 * to the next trading day; rows imported before that rule carry the clock
 * date. The only evidence is the ORIGINAL statement of each import batch,
 * re-parsed by today's parser. Logic: lib/repair/ibkr-overnight-trade-dates.ts.
 *
 * Usage (from the repo root; dry run is the default):
 *   npx tsx scripts/repair-ibkr-overnight-trade-dates.ts --db /path/to/copy.db --manifest /path/manifest.json
 *   REPAIR_DB_PATH=/path/to/copy.db npx tsx scripts/repair-ibkr-overnight-trade-dates.ts --manifest /path/manifest.json [--apply]
 *
 * Manifest (the direction backfill's format): [{ "batchId": 123, "path": "/absolute/original-statement.csv" }].
 * Each batch's import_batches.filename must equal the file's basename. Keep a
 * real manifest under gitignored data/repair-configs/.
 *
 * There is no default database. The dry run opens it read-only and prints
 * counts only (no amounts, symbols or dates). --apply takes a backup through
 * takeBackup, writes trade_date and notes only, and bumps tax_input_generation
 * once when a row changed. It does not recompute lots or touch saved trade
 * reviews: rehearse scripts/recompute-tax-lots-v2.ts on the same database next.
 * Rehearse --apply on a VACUUM copy first; a live run needs the owner's go.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { parseIbkrActivity } from "../lib/import/parsers/ibkr-activity";
import { takeBackup } from "../lib/backup/take-backup";
import {
  applyIbkrTradeDateRepair,
  planIbkrTradeDateRepair,
  type IbkrTradeDateUnexplainedReason,
} from "../lib/repair/ibkr-overnight-trade-dates";

const REASONS: IbkrTradeDateUnexplainedReason[] = [
  "no_statement_row",
  "date_mismatch",
  "out_of_scope",
  "calendar_not_covered",
];

function optionValue(args: string[], key: string): string | undefined {
  const i = args.indexOf(key);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value == null || value.startsWith("--")) throw new Error(`${key} needs a value`);
  return value;
}

function readManifest(file: string): Array<{ batchId: number; path: string }> {
  const manifest: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(manifest)) throw new Error("Manifest must be an array");
  const entries = manifest.map((entry: unknown) => {
    if (entry == null || typeof entry !== "object" ||
        !("batchId" in entry) || typeof entry.batchId !== "number" || !Number.isInteger(entry.batchId) ||
        !("path" in entry) || typeof entry.path !== "string" || !path.isAbsolute(entry.path)) {
      throw new Error("Each manifest entry requires an integer batchId and absolute path");
    }
    return { batchId: entry.batchId, path: entry.path };
  });
  if (new Set(entries.map((e) => e.batchId)).size !== entries.length) throw new Error("Duplicate batch in manifest");
  return entries;
}

async function main() {
  const args = process.argv.slice(2);
  const dbArg = optionValue(args, "--db") ?? process.env.REPAIR_DB_PATH;
  if (!dbArg) throw new Error("No database named. Pass --db <path> or set REPAIR_DB_PATH (there is no default)");
  const dbPath = path.resolve(dbArg);
  const apply = args.includes("--apply");
  console.log(`Database: ${dbPath}`);

  const manifestPath = optionValue(args, "--manifest");
  if (!manifestPath) throw new Error("Required: --manifest <manifest.json>");
  const entries = readManifest(manifestPath);

  const db = new Database(dbPath, { readonly: !apply, fileMustExist: true });
  try {
    const statements = entries.map((entry) => {
      const batch = db.prepare("SELECT filename FROM import_batches WHERE id=?").get(entry.batchId) as
        | { filename: string }
        | undefined;
      if (batch?.filename !== path.basename(entry.path)) throw new Error(`Batch ${entry.batchId} filename does not match`);
      return {
        batchId: entry.batchId,
        filename: batch.filename,
        parsed: parseIbkrActivity(fs.readFileSync(entry.path, "utf8"), batch.filename).transactions,
      };
    });

    const plan = planIbkrTradeDateRepair(db, statements);
    const redated = plan.changes.filter((c) => c.from !== c.to).length;
    console.log(`statements: ${statements.length}`);
    console.log(`changes: ${plan.changes.length} (re-dated ${redated}, execution-time line only ${plan.changes.length - redated})`);
    console.log(`month-crossers: ${plan.changes.filter((c) => c.crossesMonth).length}`);
    for (const reason of REASONS) {
      console.log(`unexplained ${reason}: ${plan.unexplained.filter((u) => u.reason === reason).length}`);
    }
    console.log(`affected saved round trips (listed, not rewritten): ${plan.affectedRoundTrips.length}`);

    if (!apply) {
      console.log("dry run: nothing written. Pass --apply to write.");
      return;
    }
    const backup = await takeBackup(db, { purpose: "pre-ibkr-trade-date-repair" });
    console.log(`Backup: ${backup.path}`);
    const result = applyIbkrTradeDateRepair(db, plan);
    console.log(`updated: ${result.updated}`);
    console.log(`tax input generation bumped: ${result.taxInputGeneration == null ? "no" : "yes"}`);
    console.log("next: rehearse scripts/recompute-tax-lots-v2.ts on this same database");
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
