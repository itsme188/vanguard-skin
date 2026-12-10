/**
 * Replace stored TWS price rows that hold the PREVIOUS session's close with
 * their own day's close (docs/DECISIONS.md 2026-12-08). Logic and the exact
 * match rule: lib/repair/tws-price-session-lag.ts.
 *
 * Usage (from the repo root; dry run is the default):
 *   npx tsx scripts/repair-tws-price-session-lag.ts --db /path/to/copy.db [--list] [--apply]
 *   REPAIR_DB_PATH=/path/to/copy.db npx tsx scripts/repair-tws-price-session-lag.ts
 *
 * There is no default database. The dry run opens it read-only and prints
 * counts only. --apply takes a backup through takeBackup, rewrites the planned
 * prices in one transaction (each re-checked against its planned old value),
 * then recomputes daily valuations. Rehearse on a copy first; a live run needs
 * the owner's go and the app quit (the sync writes prices).
 */
import path from "node:path";
import Database from "better-sqlite3";
import { takeBackup } from "../lib/backup/take-backup";
import { computeDailyValuations } from "../lib/compute/daily-valuation";
import {
  applyTwsPriceSessionLagRepair,
  formatTwsPriceSessionLagReport,
  planTwsPriceSessionLagRepair,
} from "../lib/repair/tws-price-session-lag";

function optionValue(args: string[], key: string): string | undefined {
  const i = args.indexOf(key);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value == null || value.startsWith("--")) throw new Error(`${key} needs a value`);
  return value;
}

async function main() {
  const args = process.argv.slice(2);
  const dbArg = optionValue(args, "--db") ?? process.env.REPAIR_DB_PATH;
  if (!dbArg) throw new Error("No database named. Pass --db <path> or set REPAIR_DB_PATH (there is no default)");
  const dbPath = path.resolve(dbArg);
  const apply = args.includes("--apply");
  console.log(`Database: ${dbPath}`);

  const db = new Database(dbPath, { readonly: !apply, fileMustExist: true });
  try {
    if (apply) db.pragma("busy_timeout = 10000");
    const plan = planTwsPriceSessionLagRepair(db);
    for (const line of formatTwsPriceSessionLagReport(plan, { list: args.includes("--list") })) console.log(line);
    if (!apply) {
      console.log("dry run: nothing written. Pass --apply to write.");
      return;
    }
    const backup = await takeBackup(db, { purpose: "pre-tws-price-session-lag-repair" });
    console.log(`Backup: ${backup.path}`);
    const result = applyTwsPriceSessionLagRepair(db, plan);
    console.log(`updated: ${result.updated}, changed since plan (left alone): ${result.skippedChanged}`);
    computeDailyValuations(db);
    console.log("daily valuations recomputed");
  } finally {
    db.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
