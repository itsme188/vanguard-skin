/**
 * Restoring the matured-bond statement rows the old purge deleted
 * (docs/DECISIONS.md 2026-12-08). Synthetic bonds and figures only.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import {
  applyMaturedBondRestore,
  planMaturedBondRestore,
  readCsvCandidates,
  readDonorCandidates,
} from "@/lib/repair/matured-bond-statement-rows";

const TODAY = "2026-12-09";
const ACCOUNT = "Test Taxable";
const HEADER = "account,as_of_date,symbol,security_name,security_type,quantity,cost_basis,market_value";
let db: Database.Database;
let dir: string;

function fresh(): Database.Database {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  runMigrations(d);
  d.prepare("INSERT INTO accounts (name) VALUES (?)").run(ACCOUNT);
  d.prepare("INSERT INTO securities (symbol, security_type, maturity_date) VALUES ('912797ZZ9', 'Bond', '2026-11-12')").run();
  d.prepare("INSERT INTO securities (symbol, security_type, maturity_date) VALUES ('912797YY8', 'Bond', '2027-04-15')").run();
  d.prepare("INSERT INTO securities (symbol, security_type) VALUES ('AAA', 'Stock')").run();
  return d;
}
function batch(d: Database.Database, filename: string): number {
  return Number(d.prepare("INSERT INTO import_batches (filename, source_type) VALUES (?, 'canonical-csv')").run(filename).lastInsertRowid);
}
function csv(name: string, rows: string[]): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, [HEADER, ...rows].join("\n") + "\n");
  return p;
}
/** Ids by name: migrations seed rows of their own, so never assume id 1. */
const ids = (d: Database.Database) => ({
  a: (d.prepare("SELECT id FROM accounts WHERE name = ?").get(ACCOUNT) as { id: number }).id,
  s: (d.prepare("SELECT id FROM securities WHERE symbol = '912797ZZ9'").get() as { id: number }).id,
});
const rows = (d: Database.Database) =>
  d.prepare("SELECT s.symbol, h.as_of_date, h.quantity, h.cost_basis, h.source_key, h.import_batch_id FROM holdings h JOIN securities s ON s.id = h.security_id ORDER BY 2, 1").all();

beforeEach(() => {
  db = fresh();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "matured-bond-restore-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("matured-bond statement row restore", () => {
  it("restores only the matured bond's rows, under the original key and batch", () => {
    const b = batch(db, "Holdings_202609.csv");
    const p = csv("Holdings_202609.csv", [
      `${ACCOUNT},2026-09-30,912797ZZ9,Bill A,Bond,1000,990.00,995.00`,
      `${ACCOUNT},2026-09-30,912797YY8,Bill B,Bond,1000,980.00,985.00`,
      `${ACCOUNT},2026-09-30,AAA,A Inc,Stock,10,100.00,120.00`,
    ]);
    const sources = [{ batchId: b, path: p }];
    const plan = planMaturedBondRestore(db, readCsvCandidates(db, sources, TODAY), { today: TODAY, csvSources: sources });
    expect(plan.items).toHaveLength(1);
    expect(applyMaturedBondRestore(db, plan)).toEqual({ inserted: 1, unchanged: 0 });
    expect(rows(db)).toEqual([
      {
        symbol: "912797ZZ9",
        as_of_date: "2026-09-30",
        quantity: 1000,
        cost_basis: 990,
        source_key: `canonical:hold:${ACCOUNT}:912797ZZ9:2026-09-30`,
        import_batch_id: b,
      },
    ]);
    // A second run finds the row present and writes nothing.
    const again = planMaturedBondRestore(db, readCsvCandidates(db, sources, TODAY), { today: TODAY, csvSources: sources });
    expect(again.items).toHaveLength(0);
    expect(again.skipped.already_present).toBe(1);
  });

  it("refuses a CSV whose batch was imported from another file", () => {
    const b = batch(db, "Something_else.csv");
    const p = csv("Holdings_202609.csv", [`${ACCOUNT},2026-09-30,912797ZZ9,Bill A,Bond,1000,990.00,995.00`]);
    const sources = [{ batchId: b, path: p }];
    const plan = planMaturedBondRestore(db, readCsvCandidates(db, sources, TODAY), { today: TODAY, csvSources: sources });
    expect(plan.items).toHaveLength(0);
    expect(plan.skipped.batch_missing_or_renamed).toBe(1);
  });

  it("overwrites a tombstone on the same day but never another statement row", () => {
    const b = batch(db, "Holdings_202609.csv");
    const p = csv("Holdings_202609.csv", [`${ACCOUNT},2026-09-30,912797ZZ9,Bill A,Bond,1000,990.00,995.00`]);
    db.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, 0, '2026-09-30', 'recon:closed-equity:1:1:2026-09-30:stmt')",
    ).run(ids(db).a, ids(db).s);
    const sources = [{ batchId: b, path: p }];
    let plan = planMaturedBondRestore(db, readCsvCandidates(db, sources, TODAY), { today: TODAY, csvSources: sources });
    expect(applyMaturedBondRestore(db, plan).inserted).toBe(1);
    expect((rows(db)[0] as { quantity: number }).quantity).toBe(1000);

    db.prepare("DELETE FROM holdings").run();
    db.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, 500, '2026-09-30', 'vanguard-pdf:hold:x')",
    ).run(ids(db).a, ids(db).s);
    plan = planMaturedBondRestore(db, readCsvCandidates(db, sources, TODAY), { today: TODAY, csvSources: sources });
    expect(plan.skipped.blocked_by_statement_row).toBe(1);
    expect(plan.items).toHaveLength(0);
  });

  it("copies a donor backup's statement row only when the batch is the same file in both", () => {
    const donor = fresh();
    const kept = batch(donor, "Holdings_202603.csv");
    const renamed = batch(donor, "Old_name.csv");
    donor.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key, import_batch_id) VALUES (?, ?, 2000, 1980, '2026-03-27', ?, ?)",
    ).run(ids(donor).a, ids(donor).s, `canonical:hold:${ACCOUNT}:912797ZZ9:2026-03-27`, kept);
    donor.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key, import_batch_id) VALUES (?, ?, 2000, 1980, '2026-04-30', ?, ?)",
    ).run(ids(donor).a, ids(donor).s, `canonical:hold:${ACCOUNT}:912797ZZ9:2026-04-30`, renamed);
    donor.prepare(
      "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, 2000, '2026-04-02', 'tws-pos:1:1:2026-04-02')",
    ).run(ids(donor).a, ids(donor).s);
    batch(db, "Holdings_202603.csv");
    batch(db, "New_name.csv");

    const plan = planMaturedBondRestore(db, readDonorCandidates(donor, db, TODAY), { today: TODAY });
    expect(plan.candidates).toBe(2); // the live row is never a candidate
    expect(plan.items.map((i) => i.asOfDate)).toEqual(["2026-03-27"]);
    expect(plan.skipped.batch_missing_or_renamed).toBe(1);
  });

  it("refuses when a CSV and the donor disagree on the same statement row", () => {
    const b = batch(db, "Holdings_202609.csv");
    const p = csv("Holdings_202609.csv", [`${ACCOUNT},2026-09-30,912797ZZ9,Bill A,Bond,1000,990.00,995.00`]);
    const sources = [{ batchId: b, path: p }];
    const fromCsv = readCsvCandidates(db, sources, TODAY);
    const conflicting = { ...fromCsv[0], origin: "donor" as const, quantity: 999 };
    expect(() => planMaturedBondRestore(db, [...fromCsv, conflicting], { today: TODAY, csvSources: sources })).toThrow(/disagree/);
  });
});
