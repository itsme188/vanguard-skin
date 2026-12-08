import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { latestHoldingsPredicate } from "@/lib/queries/latest-holdings";

describe("latestHoldingsPredicate", () => {
  it("default options produce per-(account, security) key with quantity != 0 and no asOfDate", () => {
    const sql = latestHoldingsPredicate();
    expect(sql).toContain("h2.account_id = h.account_id");
    expect(sql).toContain("h2.security_id = h.security_id");
    expect(sql).toContain("h.quantity != 0");
    expect(sql).not.toContain("h2.as_of_date <=");
    expect(sql).not.toContain("h.as_of_date <=");
  });

  it("keyBy=account produces per-account key (no security_id join)", () => {
    const sql = latestHoldingsPredicate({ keyBy: "account" });
    expect(sql).toContain("h2.account_id = h.account_id");
    expect(sql).not.toContain("h2.security_id = h.security_id");
  });

  it("includeShorts=false produces quantity > 0", () => {
    const sql = latestHoldingsPredicate({ includeShorts: false });
    expect(sql).toContain("h.quantity > 0");
    expect(sql).not.toContain("h.quantity != 0");
  });

  it("asOfDate set adds both inner subquery AND outer predicate constraints (literal-substituted)", () => {
    const sql = latestHoldingsPredicate({ asOfDate: "2026-05-10" });
    expect(sql).toContain("AND h2.as_of_date <= '2026-05-10'");
    expect(sql).toContain("AND h.as_of_date <= '2026-05-10'");
    // Make sure we did NOT leave a positional ? behind
    expect(sql).not.toContain("h2.as_of_date <= ?");
    expect(sql).not.toContain("h.as_of_date <= ?");
  });

  it("asOfDate omitted produces no asOfDate clauses anywhere in the predicate", () => {
    const sql = latestHoldingsPredicate({});
    expect(sql).not.toContain("h2.as_of_date <=");
    expect(sql).not.toContain("h.as_of_date <=");
  });

  it.each([
    ["abc"],
    ["2026/05/10"],
    [""],
    ["2026-5-10"],
    ["2026-05-10T00:00:00"],
    ["2026-05-10'; DROP TABLE holdings--"],
  ])("malformed asOfDate %j throws", (badDate) => {
    expect(() => latestHoldingsPredicate({ asOfDate: badDate })).toThrow(/YYYY-MM-DD/);
  });

  it("accountFilter is appended verbatim after the qty clause", () => {
    const sql = latestHoldingsPredicate({ accountFilter: "AND h.account_id IN (?,?,?)" });
    // The qty clause is followed by the accountFilter on the same logical line
    expect(sql).toMatch(/h\.quantity != 0\s+AND h\.account_id IN \(\?,\?,\?\)/);
  });

  it("empty accountFilter yields no trailing AND", () => {
    const sql = latestHoldingsPredicate({});
    expect(sql).not.toMatch(/AND\s*$/);
  });

  it("composes all options together", () => {
    const sql = latestHoldingsPredicate({
      keyBy: "account_security",
      includeShorts: false,
      asOfDate: "2026-05-10",
      accountFilter: "AND h.account_id IN (?)",
    });
    expect(sql).toContain("h2.account_id = h.account_id AND h2.security_id = h.security_id");
    expect(sql).toContain("AND h2.as_of_date <= '2026-05-10'");
    expect(sql).toContain("AND h.as_of_date <= '2026-05-10'");
    expect(sql).toContain("h.quantity > 0");
    expect(sql).toContain("AND h.account_id IN (?)");
  });
});

// 2026-12-08: the matured-bond purge no longer deletes statement rows, so a
// bill that matured after its last statement date would otherwise stay the
// "latest" row for its pair until the next statement closes it. The shared
// predicate is where every current-holdings reader learns it is gone.
describe("latestHoldingsPredicate — matured bonds", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    const acct = (
      db.prepare("INSERT INTO accounts (name) VALUES ('Taxable') RETURNING id").get() as { id: number }
    ).id;
    const add = (symbol: string, type: string, maturity: string | null) => {
      const id = (
        db
          .prepare(
            "INSERT INTO securities (symbol, security_type, maturity_date) VALUES (?, ?, ?) RETURNING id",
          )
          .get(symbol, type, maturity) as { id: number }
      ).id;
      db.prepare(
        "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, 10, '2026-10-31', ?)",
      ).run(acct, id, `canonical:hold:Taxable:${symbol}:2026-10-31`);
    };
    add("ZZBILL", "Bond", "2026-11-12");
    add("ZZNOTE", "Bond", "2030-01-15");
    add("ZZSTOCK", "Stock", null);
  });

  const symbols = (opts: Parameters<typeof latestHoldingsPredicate>[0]) =>
    (
      db
        .prepare(
          `SELECT s.symbol FROM holdings h JOIN securities s ON s.id = h.security_id
            WHERE ${latestHoldingsPredicate(opts)} ORDER BY s.symbol`,
        )
        .all() as { symbol: string }[]
    ).map((r) => r.symbol);

  it("leaves out a bond past its maturity date as of the given day", () => {
    expect(symbols({ asOfDate: "2026-11-13" })).toEqual(["ZZNOTE", "ZZSTOCK"]);
  });

  it("keeps it on and before its maturity day", () => {
    expect(symbols({ asOfDate: "2026-11-12" })).toEqual(["ZZBILL", "ZZNOTE", "ZZSTOCK"]);
    expect(symbols({ asOfDate: "2026-11-01" })).toEqual(["ZZBILL", "ZZNOTE", "ZZSTOCK"]);
  });

  it("measures against the Eastern today when no as-of date is given", () => {
    // The fixture bill matured in 2026-11; any run date after that leaves it out.
    expect(symbols({})).toEqual(["ZZNOTE", "ZZSTOCK"]);
  });

  it("applies to the per-account keying too", () => {
    expect(symbols({ keyBy: "account", asOfDate: "2026-11-13" })).toEqual(["ZZNOTE", "ZZSTOCK"]);
  });
});
