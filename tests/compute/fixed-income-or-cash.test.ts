// tests/compute/fixed-income-or-cash.test.ts
//
// Ruling R1 (Analysis Diagnostics phase A, 2026-12-11): one predicate for
// "a holding with no equity style", with a SQL twin built from the shared
// bond-category set and the cash-equivalent SQL twin. These tests pin the JS
// and SQL sides to each other over a fixture table, and the option rule
// (an option is fixed income or cash when its UNDERLYING is).
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import {
  fixedIncomeOrCashHoldingSql,
  fixedIncomeOrCashSql,
  isFixedIncomeOrCash,
  isFixedIncomeOrCashHolding,
} from "@/lib/compute/fixed-income-or-cash";

type Row = { security_type: string | null; fund_category: string | null };

const NAMED: Array<{ label: string; row: Row; expected: boolean }> = [
  { label: "a Treasury bond", row: { security_type: "Bond", fund_category: "US Treasury" }, expected: true },
  { label: "a T-bill with no category", row: { security_type: "bond", fund_category: null }, expected: true },
  { label: "a corporate bond", row: { security_type: "Bond", fund_category: null }, expected: true },
  { label: "money market by type", row: { security_type: "money_market", fund_category: null }, expected: true },
  { label: "money market by type (spaced)", row: { security_type: "Money Market", fund_category: null }, expected: true },
  { label: "money market by category", row: { security_type: "Mutual Fund", fund_category: "Cash Equivalent" }, expected: true },
  { label: "money market labelled Stock", row: { security_type: "Stock", fund_category: "Money Market" }, expected: true },
  { label: "a bond ETF", row: { security_type: "ETF", fund_category: "US Aggregate Bond" }, expected: true },
  { label: "a bond mutual fund", row: { security_type: "Mutual Fund", fund_category: "US Long-Term Treasury" }, expected: true },
  { label: "a TIPS fund (mutual_fund spelling)", row: { security_type: "mutual_fund", fund_category: "TIPS" }, expected: true },
  { label: "a leveraged/inverse fund", row: { security_type: "ETF", fund_category: "Leveraged/Inverse" }, expected: false },
  {
    label: "a qualified leveraged/inverse fund",
    row: { security_type: "ETF", fund_category: "Leveraged/Inverse (Commodities)" },
    expected: false,
  },
  { label: "an equity ETF", row: { security_type: "ETF", fund_category: "US Large Blend" }, expected: false },
  {
    label: "a sector-synonym category",
    row: { security_type: "ETF", fund_category: "Technology" },
    expected: false,
  },
  { label: "a stock", row: { security_type: "Stock", fund_category: null }, expected: false },
  {
    label: "a stock with a bond category (type gate)",
    row: { security_type: "Stock", fund_category: "US Treasury" },
    expected: false,
  },
  { label: "nothing on file", row: { security_type: null, fund_category: null }, expected: false },
  { label: "an option row itself", row: { security_type: "Option", fund_category: null }, expected: false },
];

function freshDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE securities (id INTEGER PRIMARY KEY, symbol TEXT, security_type TEXT, fund_category TEXT, underlying_symbol TEXT)");
  return db;
}

describe("isFixedIncomeOrCash (R1)", () => {
  it.each(NAMED)("$label", ({ row, expected }) => {
    expect(isFixedIncomeOrCash(row)).toBe(expected);
  });

  it("the SQL twin agrees with the JS predicate on every case, padded and cased", () => {
    const db = freshDb();
    const types = [null, "", "Stock", "ETF", "etf", "Mutual Fund", "mutual_fund", "Bond", "BOND", "Option", "money_market", "Money Market"];
    const categories = [
      null,
      "",
      "US Treasury",
      "us aggregate bond",
      "TIPS",
      "Emerging Markets Bond",
      "Cash Equivalent",
      "Money Market",
      "Leveraged/Inverse",
      "Leveraged/Inverse (Commodities)",
      "US Large Blend",
      "Technology",
      "Short-Term Bond",
    ];
    const paddings = ["", " ", "\t", " "];
    const pad = (v: string | null, p: string) => (v == null ? null : `${p}${v}${p}`);
    const cases: Row[] = types.flatMap((t) =>
      categories.flatMap((c) => paddings.map((p) => ({ security_type: pad(t, p), fund_category: pad(c, p) }))),
    );
    const insert = db.prepare("INSERT INTO securities (id, security_type, fund_category) VALUES (?, ?, ?)");
    cases.forEach((row, i) => insert.run(i + 1, row.security_type, row.fund_category));
    const rows = db
      .prepare(`SELECT id, CASE WHEN ${fixedIncomeOrCashSql("s")} THEN 1 ELSE 0 END AS fi FROM securities s ORDER BY id`)
      .all() as Array<{ id: number; fi: number }>;
    expect(rows.map((r) => r.fi === 1)).toEqual(cases.map(isFixedIncomeOrCash));
    // The fixture exercises both answers.
    expect(cases.filter(isFixedIncomeOrCash).length).toBeGreaterThan(20);
    expect(cases.filter((c) => !isFixedIncomeOrCash(c)).length).toBeGreaterThan(20);
  });
});

describe("isFixedIncomeOrCashHolding: an option reads its underlying", () => {
  const db = freshDb();
  const insert = db.prepare(
    "INSERT INTO securities (id, symbol, security_type, fund_category, underlying_symbol) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run(1, "ZZBND", "ETF", "US Aggregate Bond", null);
  insert.run(2, "ZZSTK", "Stock", null, null);
  insert.run(3, "ZZBND C50", "Option", null, "ZZBND");
  insert.run(4, "ZZSTK C50", "Option", null, "ZZSTK");
  insert.run(5, "ZZGONE C50", "Option", null, "ZZGONE"); // no underlying row
  insert.run(6, "ZZTSY", "Bond", "US Treasury", null);
  insert.run(7, "ZZMMF", "Mutual Fund", "Cash Equivalent", null);

  const sqlRows = db
    .prepare(
      `SELECT s.id, CASE WHEN ${fixedIncomeOrCashHoldingSql("s", "s_u")} THEN 1 ELSE 0 END AS fi
       FROM securities s LEFT JOIN securities s_u ON s_u.symbol = s.underlying_symbol
       ORDER BY s.id`,
    )
    .all() as Array<{ id: number; fi: number }>;
  const all = db.prepare("SELECT * FROM securities ORDER BY id").all() as Array<
    Row & { id: number; symbol: string; underlying_symbol: string | null }
  >;
  const bySymbol = new Map(all.map((r) => [r.symbol, r]));
  const jsAnswers = all.map((r) =>
    isFixedIncomeOrCashHolding(r, r.underlying_symbol ? bySymbol.get(r.underlying_symbol) ?? null : null),
  );

  it("an option on a bond ETF is fixed income; an option on a stock is not; an orphan option is not", () => {
    expect(jsAnswers).toEqual([true, false, true, false, false, true, true]);
  });

  it("the SQL twin agrees row for row", () => {
    expect(sqlRows.map((r) => r.fi === 1)).toEqual(jsAnswers);
  });
});
