/**
 * Restore the statement holdings rows of matured bonds that the old purge
 * deleted (docs/DECISIONS.md 2026-12-08). Logic and the rules a row must pass:
 * lib/repair/matured-bond-statement-rows.ts.
 *
 * Usage (from the repo root; dry run is the default):
 *   npx tsx scripts/repair-matured-bond-statement-rows.ts --db /path/to/copy.db \
 *     --manifest /path/manifest.json [--donor-db /path/pre-purge-backup.db] [--list] [--apply]
 *
 * Manifest: [{ "batchId": 101, "path": "/absolute/Account_holdings_202608.csv" }],
 * the archived canonical holdings CSVs and the batch that originally imported
 * each (its import_batches.filename must equal the file's basename). Keep the
 * real manifest under gitignored data/repair-configs/. --donor-db names an
 * older backup taken before 2026-05-12 (opened read-only) for months with no
 * archived CSV. Point it at a copy extracted to a scratch folder, never at a
 * file inside the backup folder: SQLite may leave -shm/-wal files beside it.
 *
 * There is no default database. The dry run opens it read-only and prints
 * counts only. --apply takes a backup through takeBackup, inserts the rows
 * with their original source keys and batches in one transaction, then
 * recomputes daily valuations. Rehearse on a copy first; a live run needs the
 * owner's go and the app quit.
 */
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { takeBackup } from "../lib/backup/take-backup";
import { computeDailyValuations } from "../lib/compute/daily-valuation";
import { todayET } from "../lib/calendar/date-utils";
import {
  applyMaturedBondRestore,
  formatMaturedBondRestoreReport,
  planMaturedBondRestore,
  readCsvCandidates,
  readDonorCandidates,
  type CsvSource,
} from "../lib/repair/matured-bond-statement-rows";

function optionValue(args: string[], key: string): string | undefined {
  const i = args.indexOf(key);
  if (i === -1) return undefined;
  const value = args[i + 1];
  if (value == null || value.startsWith("--")) throw new Error(`${key} needs a value`);
  return value;
}

function readManifest(file: string): CsvSource[] {
  const manifest: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(manifest)) throw new Error("Manifest must be an array");
  return manifest.map((entry: unknown) => {
    if (entry == null || typeof entry !== "object" ||
        !("batchId" in entry) || typeof entry.batchId !== "number" || !Number.isInteger(entry.batchId) ||
        !("path" in entry) || typeof entry.path !== "string" || !path.isAbsolute(entry.path)) {
      throw new Error("Each manifest entry requires an integer batchId and absolute path");
    }
    return { batchId: entry.batchId, path: entry.path };
  });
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
  const sources = readManifest(manifestPath);
  const donorPath = optionValue(args, "--donor-db");

  const db = new Database(dbPath, { readonly: !apply, fileMustExist: true });
  try {
    if (apply) db.pragma("busy_timeout = 10000");
    const today = todayET();
    const candidates = readCsvCandidates(db, sources, today);
    if (donorPath) {
      console.log(`Donor (read-only): ${path.resolve(donorPath)}`);
      const donor = new Database(path.resolve(donorPath), { readonly: true, fileMustExist: true });
      try {
        candidates.push(...readDonorCandidates(donor, db, today));
      } finally {
        donor.close();
      }
    }
    const plan = planMaturedBondRestore(db, candidates, { today, csvSources: sources });
    for (const line of formatMaturedBondRestoreReport(plan, { list: args.includes("--list") })) console.log(line);
    if (!apply) {
      console.log("dry run: nothing written. Pass --apply to write.");
      return;
    }
    const backup = await takeBackup(db, { purpose: "pre-matured-bond-row-restore" });
    console.log(`Backup: ${backup.path}`);
    const result = applyMaturedBondRestore(db, plan);
    console.log(`inserted: ${result.inserted}, unchanged: ${result.unchanged}`);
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
