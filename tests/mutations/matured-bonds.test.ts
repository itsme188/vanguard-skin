import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { purgeMaturedBondHoldings } from "@/lib/mutations/matured-bonds";

function seedHolding(
  db: Database.Database,
  symbol: string,
  securityType: string,
  maturityDate: string | null,
  opts: { accountName?: string; sourceKey?: string; asOfDate?: string } = {},
): number {
  const accountId = (
    db.prepare(
      `INSERT INTO accounts (name) VALUES (?)
       ON CONFLICT(name) DO UPDATE SET name = name
       RETURNING id`,
    ).get(opts.accountName ?? `acct-${symbol}`) as { id: number }
  ).id;
  const securityId = (
    db.prepare(
      `INSERT INTO securities (symbol, security_type, maturity_date)
       VALUES (?, ?, ?) RETURNING id`,
    ).get(symbol, securityType, maturityDate) as { id: number }
  ).id;
  db.prepare(
    `INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(accountId, securityId, 10, opts.asOfDate ?? "2026-07-10", opts.sourceKey ?? null);
  return securityId;
}

function accountId(db: Database.Database, name: string): number {
  return (db.prepare(`SELECT id FROM accounts WHERE name = ?`).get(name) as { id: number }).id;
}

describe("purgeMaturedBondHoldings", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
  });

  it("deletes holdings for bonds past maturity with default 1-day grace", () => {
    seedHolding(db, "TBILL_STALE", "bond", "2026-04-14"); // long matured
    const purged = purgeMaturedBondHoldings(db);
    expect(purged).toBe(1);
    const remaining = db.prepare("SELECT COUNT(*) AS n FROM holdings").get() as { n: number };
    expect(remaining.n).toBe(0);
  });

  it("preserves bonds whose maturity is in the future", () => {
    seedHolding(db, "TBOND_LIVE", "bond", "2099-01-01");
    const purged = purgeMaturedBondHoldings(db);
    expect(purged).toBe(0);
    const remaining = db.prepare("SELECT COUNT(*) AS n FROM holdings").get() as { n: number };
    expect(remaining.n).toBe(1);
  });

  it("preserves yesterday's maturity within the 1-day grace window", () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    seedHolding(db, "FRESH_MATURE", "bond", yesterday);
    const purged = purgeMaturedBondHoldings(db);
    expect(purged).toBe(0);
  });

  it("never touches non-bond securities even with past maturity_date", () => {
    seedHolding(db, "OPT_X", "option", "2026-04-14");
    const purged = purgeMaturedBondHoldings(db);
    expect(purged).toBe(0);
    const remaining = db.prepare("SELECT COUNT(*) AS n FROM holdings").get() as { n: number };
    expect(remaining.n).toBe(1);
  });

  it("respects a custom grace window", () => {
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      .toISOString()
      .slice(0, 10);
    seedHolding(db, "OLD_BOND", "bond", tenDaysAgo);
    expect(purgeMaturedBondHoldings(db, 30)).toBe(0); // 30-day grace, still preserved
    expect(purgeMaturedBondHoldings(db, 5)).toBe(1); // 5-day grace, purged
  });

  it("preserves bonds with no maturity_date (defensive null guard)", () => {
    seedHolding(db, "NO_MATURITY", "bond", null);
    const purged = purgeMaturedBondHoldings(db);
    expect(purged).toBe(0);
    const remaining = db.prepare("SELECT COUNT(*) AS n FROM holdings").get() as { n: number };
    expect(remaining.n).toBe(1);
  });

  // Regression (2026-12-08): the unscoped purge runs after every import and
  // every sync, and it deleted the statement rows of every matured Treasury
  // bill, so the months the bill was really held lost it from holdings (its
  // value fell into inferred cash). Same class as the option purge fixed
  // 2026-11-04.
  it("never deletes a statement-sourced row for a bond that matured after that snapshot date", () => {
    seedHolding(db, "ZZBILL1", "bond", "2026-11-12", {
      accountName: "Taxable",
      sourceKey: "canonical:hold:Vanguard Taxable:ZZBILL1:2026-10-31",
      asOfDate: "2026-10-31",
    });
    seedHolding(db, "ZZBILL2", "bond", "2026-11-12", {
      accountName: "Taxable",
      sourceKey: "vanguard-pdf:holding:1:9:2026-10-31",
      asOfDate: "2026-10-31",
    });

    const purged = purgeMaturedBondHoldings(db, 1, { today: "2026-12-08" });
    expect(purged).toBe(0);
    // The unscoped production path (no options) keeps them too.
    expect(purgeMaturedBondHoldings(db)).toBe(0);
    const remaining = db
      .prepare(`SELECT COUNT(*) AS n FROM holdings`)
      .get() as { n: number };
    expect(remaining.n).toBe(2);
  });

  it("still deletes a live-sync row for a matured bond, statement row kept", () => {
    const securityId = seedHolding(db, "ZZBILL3", "bond", "2026-11-12", {
      accountName: "Taxable2",
      sourceKey: "canonical:hold:Vanguard Taxable:ZZBILL3:2026-10-31",
      asOfDate: "2026-10-31",
    });
    const acct = accountId(db, "Taxable2");
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(acct, securityId, 10, "2026-11-11", "plaid:1:3:2026-11-11");

    expect(purgeMaturedBondHoldings(db)).toBe(1);
    const remaining = db
      .prepare(`SELECT as_of_date, source_key FROM holdings ORDER BY as_of_date`)
      .all() as { as_of_date: string; source_key: string }[];
    expect(remaining).toEqual([
      {
        as_of_date: "2026-10-31",
        source_key: "canonical:hold:Vanguard Taxable:ZZBILL3:2026-10-31",
      },
    ]);
  });

  it("scoped Plaid mode deletes only live-origin rows in the synced account, using explicit ET today", () => {
    seedHolding(db, "ZZTB1", "bond", "2026-07-03", {
      accountName: "Taxable",
      sourceKey: "plaid:1:1:2026-07-10",
    });
    seedHolding(db, "ZZTB2", "bond", "2026-07-03", {
      accountName: "Other",
      sourceKey: "plaid:2:2:2026-07-10",
    });
    seedHolding(db, "ZZTB3", "bond", "2026-07-03", {
      accountName: "Taxable",
      sourceKey: "vanguard-pdf:holding:1:3:2026-06-30",
    });
    seedHolding(db, "ZZTB4", "bond", "2026-07-10", {
      accountName: "Taxable",
      sourceKey: "plaid:1:4:2026-07-10",
    });

    const purged = purgeMaturedBondHoldings(db, 1, {
      accountId: accountId(db, "Taxable"),
      liveOnly: true,
      today: "2026-07-10",
    });

    expect(purged).toBe(1);
    const remaining = db
      .prepare(
        `SELECT s.symbol, h.source_key
           FROM holdings h JOIN securities s ON s.id = h.security_id
          ORDER BY s.symbol`,
      )
      .all() as { symbol: string; source_key: string }[];
    expect(remaining.map((r) => r.symbol)).toEqual(["ZZTB2", "ZZTB3", "ZZTB4"]);
  });
});
