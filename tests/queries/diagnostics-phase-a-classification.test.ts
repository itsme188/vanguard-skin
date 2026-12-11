// tests/queries/diagnostics-phase-a-classification.test.ts
//
// Analysis Diagnostics phase A (plan docs/superpowers/plans/
// 2026-12-11-diagnostics-phase-a.md), rulings R2-R5 on the query side:
//   R2  Market Cap and Style: a bond, bond fund or cash fund (an option
//       through its underlying) is `Not applicable`, and drills back out;
//   R3  Portfolio Tilts read the Breakdown's bucket expression; the 30%
//       guard counts `Not applicable` as classified and Unknown as not;
//   R4  Sector: a sectorless bond is Fixed Income (never its "US Treasury"
//       category), a cash fund is "Cash-equivalent funds" even with cached
//       look-through weights, on the Breakdown, its drill-down and the tilt;
//   R5  five company-business factors read `Not applicable` for those rows
//       in the factor Breakdown and its drawer; the heatmap keeps stored
//       levels and carries a flag;
// plus conservation: no dimension gains or loses a cent of value or exposure.
//
// Invented symbols and round figures only.
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { todayET } from "@/lib/calendar/date-utils";
import {
  ANALYSIS_CASH_FUNDS_SECTOR,
  getAllocationByDimension,
  getFactorHeatmap,
  type AllocationDimension,
  type AllocationEntry,
} from "@/lib/queries/analysis";
import { getHoldingsInBucket } from "@/lib/queries/drill-down";
import { computeFactorAnalysis } from "@/lib/compute/factors";
import { FACTOR_COLUMNS, type FactorColumn } from "@/lib/factors";

let db: Database.Database;
const TODAY = todayET();
const EXPIRY = `${Number(TODAY.slice(0, 4)) + 2}-06-20`;
const NA = "Not applicable";

// Migration 002 seeds accounts 1 (Vanguard Taxable), 2 (Roth), 3 (IBKR).
const A = 1;
const B = 3;

interface SecOpts {
  type?: string;
  sector?: string | null;
  fund?: string | null;
  size?: string | null;
  style?: string | null;
  geo?: string | null;
  underlying?: string;
  optionType?: string;
  strike?: number;
  multiplier?: number;
  maturity?: string;
}

function sec(symbol: string, o: SecOpts = {}): number {
  return db
    .prepare(
      `INSERT INTO securities (symbol, name, security_type, sector, fund_category, market_cap_category, style,
                               geography, underlying_symbol, option_type, strike_price, expiration_date,
                               maturity_date, currency, multiplier, classification_source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?, 'test')`
    )
    .run(
      symbol,
      `${symbol} Holdings`,
      o.type ?? "Stock",
      o.sector ?? null,
      o.fund ?? null,
      o.size ?? null,
      o.style ?? null,
      o.geo ?? null,
      o.underlying ?? null,
      o.optionType ?? null,
      o.strike ?? null,
      o.optionType ? EXPIRY : null,
      o.maturity ?? null,
      o.multiplier ?? 1
    ).lastInsertRowid as number;
}

function hold(account: number, securityId: number, quantity: number, price?: number) {
  db.prepare(
    `INSERT INTO holdings (account_id, security_id, quantity, cost_basis, as_of_date, source_key)
     VALUES (?, ?, ?, NULL, ?, ?)`
  ).run(account, securityId, quantity, TODAY, `p:${account}:${securityId}`);
  if (price !== undefined) {
    db.prepare(`INSERT OR REPLACE INTO prices (security_id, date, close_price, source) VALUES (?, ?, ?, 'test')`).run(
      securityId,
      TODAY,
      price
    );
  }
}

function factors(securityId: number, levels: Partial<Record<FactorColumn, string>>, source = "csv_import") {
  const cols = Object.keys(levels) as FactorColumn[];
  db.prepare(
    `INSERT INTO security_factors (security_id, ${cols.join(", ")}, factor_source)
     VALUES (?, ${cols.map(() => "?").join(", ")}, ?)`
  ).run(securityId, ...cols.map((c) => levels[c]!), source);
}

function weights(symbol: string, rows: Array<[string, number]>) {
  for (const [sector, pct] of rows) {
    db.prepare(
      `INSERT INTO etf_sector_weights (etf_symbol, sector, weight_pct, as_of_date, source) VALUES (?, ?, ?, ?, 'test')`
    ).run(symbol, sector, pct, TODAY);
  }
}

/**
 * The book. Values (USD): ZZSTK 1000; ZZSHT -100 in A and -60 in B (a short
 * held in two accounts); ZZTSY 1980 (2000 face at 99); ZZCORP 1000 (a bond
 * with a stored sector); ZZBND 500 (bond ETF); ZZMMF 300 (cash fund WITH
 * cached look-through weights); ZZEQ 400 (equity ETF, 50/50 weights); ZZOPT
 * 0 (unpriced call on ZZSTK, carries delta exposure); ZZBOPT 150 (priced call
 * on the bond ETF); ZZUNC 100 (no classification). Total 5270.
 */
const BOOK_TOTAL = 5270;
const FI_SYMBOLS = ["ZZBND", "ZZBOPT", "ZZCORP", "ZZMMF", "ZZTSY"];
const FI_VALUE = 1980 + 1000 + 500 + 300 + 150;

function seedBook() {
  const stk = sec("ZZSTK", { sector: "Technology", size: "Large Cap", style: "Growth", geo: "US" });
  hold(A, stk, 10, 100);
  factors(stk, { ai_exposure: "High", interest_rate_sensitive: "Low", growth_vs_value: "Growth", tariff_exposure: "Low" });

  const sht = sec("ZZSHT", { sector: "Financials", size: "Small Cap", style: "Value", geo: "US" });
  hold(A, sht, -5, 20);
  hold(B, sht, -3, 20);
  factors(sht, { ai_exposure: "Low", interest_rate_sensitive: "Moderate", growth_vs_value: "Value" });

  const tsy = sec("ZZTSY", { type: "Bond", fund: "US Treasury", geo: "US", maturity: "2099-01-15" });
  hold(B, tsy, 2000, 99);
  // The auto_default levels the factor pass writes for a bond.
  factors(
    tsy,
    {
      ai_exposure: "No",
      growth_vs_value: "Value",
      interest_rate_sensitive: "High",
      tariff_exposure: "Low",
      crypto_adjacent: "No",
      geopolitical_onshoring: "Low",
      international_exposure: "Low",
    },
    "auto_default"
  );

  const corp = sec("ZZCORP", { type: "Bond", sector: "Utilities", fund: "US Treasury", geo: "US", maturity: "2099-06-15" });
  hold(A, corp, 1000, 100);

  const bnd = sec("ZZBND", {
    type: "ETF",
    sector: "Fixed Income",
    fund: "US Aggregate Bond",
    size: "Large Cap",
    style: "Blend",
    geo: "US",
  });
  hold(A, bnd, 10, 50);
  factors(bnd, { ai_exposure: "No", interest_rate_sensitive: "High", international_exposure: "Low", growth_vs_value: "Value" });

  const mmf = sec("ZZMMF", { type: "Mutual Fund", sector: "Fixed Income", fund: "Cash Equivalent", geo: "US" });
  hold(B, mmf, 300, 1);
  weights("ZZMMF", [["Financials", 100]]);
  factors(mmf, { ai_exposure: "Low", growth_vs_value: "Value", interest_rate_sensitive: "Low", tariff_exposure: "Low" });

  const eq = sec("ZZEQ", { type: "ETF", fund: "US Large Blend", size: "Large Cap", style: "Blend", geo: "US" });
  hold(A, eq, 4, 100);
  weights("ZZEQ", [
    ["Technology", 50],
    ["Health Care", 50],
  ]);
  factors(eq, { ai_exposure: "Moderate", growth_vs_value: "Growth", interest_rate_sensitive: "Low" });

  const opt = sec("ZZOPT", {
    type: "Option",
    sector: "Technology",
    underlying: "ZZSTK",
    optionType: "CALL",
    strike: 90,
    multiplier: 100,
  });
  hold(A, opt, 1); // no price, no basis: value 0, delta exposure off ZZSTK

  const bopt = sec("ZZBOPT", {
    type: "Option",
    sector: "Fixed Income",
    underlying: "ZZBND",
    optionType: "CALL",
    strike: 50,
    multiplier: 100,
  });
  hold(B, bopt, 1, 1.5);

  const unc = sec("ZZUNC", {});
  hold(A, unc, 2, 50);
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
});

function row(rows: AllocationEntry[], name: string): AllocationEntry | undefined {
  return rows.find((r) => r.group_name === name);
}

function drawer(dimension: AllocationDimension, bucket: string, ids?: number[]) {
  if ((FACTOR_COLUMNS as readonly string[]).includes(dimension)) {
    return getHoldingsInBucket(db, "all", { kind: "factor", factor: dimension as FactorColumn, bucket }, ids);
  }
  return getHoldingsInBucket(
    db,
    "all",
    { kind: "classification", dimension: dimension as "sector" | "market_cap_category" | "style" | "geography", bucket },
    ids
  );
}

const cents = (n: number) => Math.round(n * 100);

describe("R2: Market Cap and Style read Not applicable for fixed income and cash", () => {
  it("size: bonds, bond fund, cash fund and an option on a bond fund are Not applicable; the drawer lists exactly them", () => {
    seedBook();
    const size = getAllocationByDimension(db, "market_cap_category");
    const na = row(size, NA)!;
    expect(na.position_count).toBe(5);
    expect(cents(na.total_market_value)).toBe(cents(FI_VALUE));
    // The stored "Large Cap" on the bond ETF is not read.
    expect(cents(row(size, "Large Cap")!.total_market_value)).toBe(cents(1000 + 400));
    expect(row(size, "Unknown")!.position_count).toBe(1);

    const panel = drawer("market_cap_category", NA);
    expect(panel.map((r) => r.symbol).sort()).toEqual(FI_SYMBOLS);
    expect(cents(panel.reduce((s, r) => s + r.marketValue, 0))).toBe(cents(na.total_market_value));
  });

  it("style: the same rows, ahead of a stored Blend", () => {
    seedBook();
    const style = getAllocationByDimension(db, "style");
    expect(row(style, NA)!.position_count).toBe(5);
    expect(row(style, "Blend")!.position_count).toBe(1); // ZZEQ only, not the bond ETF
    // The unpriced call inherits its stock's style.
    expect(drawer("style", "Growth").map((r) => r.symbol).sort()).toEqual(["ZZOPT", "ZZSTK"]);
    expect(drawer("style", NA).map((r) => r.symbol).sort()).toEqual(FI_SYMBOLS);
  });

  it("geography and category are unchanged: no Not applicable row", () => {
    seedBook();
    expect(row(getAllocationByDimension(db, "geography"), NA)).toBeUndefined();
    expect(row(getAllocationByDimension(db, "fund_category"), NA)).toBeUndefined();
    expect(row(getAllocationByDimension(db, "geography"), "US")!.position_count).toBe(9);
  });
});

describe("R3: Portfolio Tilts read the Breakdown's bucket expression", () => {
  it("Not applicable and Unclassified in the tilts, long and priced only", () => {
    seedBook();
    const r = computeFactorAnalysis(db);
    // Long, priced: ZZSTK 1000, ZZTSY 1980, ZZCORP 1000, ZZBND 500, ZZMMF 300,
    // ZZEQ 400, ZZBOPT 150, ZZUNC 100 = 5430.
    const size = new Map(r.sizeTilt!.buckets.map((b) => [b.label, b.weight]));
    expect(size.get(NA)).toBeCloseTo(FI_VALUE / 5430, 12);
    expect(size.get("Large Cap")).toBeCloseTo(1400 / 5430, 12);
    expect(size.get("Unclassified")).toBeCloseTo(100 / 5430, 12);
    expect(size.has("Unknown")).toBe(false);
    const style = new Map(r.styleTilt!.buckets.map((b) => [b.label, b.weight]));
    expect(style.get(NA)).toBeCloseTo(FI_VALUE / 5430, 12);
    expect(style.get("Blend")).toBeCloseTo(400 / 5430, 12);
  });

  it("an option on a classified stock takes the stock's size and style; tilts and Breakdown agree on labels (long only)", () => {
    const stk = sec("ZZSTK", { sector: "Technology", size: "Large", style: "Growth", geo: "US" });
    hold(A, stk, 10, 100);
    const opt = sec("ZZOPT", {
      type: "Option",
      underlying: "ZZSTK",
      optionType: "CALL",
      strike: 90,
      multiplier: 100,
    });
    hold(A, opt, 1, 5); // 500, no own size/style/geography
    const tsy = sec("ZZTSY", { type: "Bond", fund: "US Treasury", geo: "US", maturity: "2099-01-15" });
    hold(A, tsy, 1000, 100);
    const unc = sec("ZZUNC", {});
    hold(A, unc, 1, 100);

    const r = computeFactorAnalysis(db);
    const size = new Map(r.sizeTilt!.buckets.map((b) => [b.label, b.weight]));
    // The legacy bare "Large" folds into "Large Cap"; the option rides along.
    expect(size.get("Large Cap")).toBeCloseTo(1500 / 2600, 12);
    const style = new Map(r.styleTilt!.buckets.map((b) => [b.label, b.weight]));
    expect(style.get("Growth")).toBeCloseTo(1500 / 2600, 12);
    const geo = new Map(r.geographyTilt!.buckets.map((b) => [b.label, b.weight]));
    expect(geo.get("US")).toBeCloseTo(2500 / 2600, 12);
    expect(geo.get("Unclassified")).toBeCloseTo(100 / 2600, 12);

    const asTilt = (label: string) => (label === "Unknown" ? "Unclassified" : label);
    for (const [dimension, tilt] of [
      ["market_cap_category", r.sizeTilt],
      ["style", r.styleTilt],
      ["geography", r.geographyTilt],
      ["sector", r.sectorTilt],
    ] as const) {
      const breakdown = getAllocationByDimension(db, dimension);
      expect(tilt!.buckets.map((b) => b.label).sort(), dimension).toEqual(
        breakdown.map((b) => (dimension === "sector" ? b.group_name : asTilt(b.group_name))).sort()
      );
      for (const b of breakdown) {
        const w = tilt!.buckets.find((t) => t.label === (dimension === "sector" ? b.group_name : asTilt(b.group_name)))!;
        expect(w.weight, `${dimension} ${b.group_name}`).toBeCloseTo(b.percentage! / 100, 12);
      }
    }
  });

  it("the 30% guard counts Not applicable as classified", () => {
    const tsy = sec("ZZTSY", { type: "Bond", fund: "US Treasury", geo: "US", maturity: "2099-01-15" });
    hold(A, tsy, 900, 100); // 900, Not applicable
    const unc = sec("ZZUNC", {});
    hold(A, unc, 1, 100); // 100, Unclassified
    const r = computeFactorAnalysis(db);
    expect(r.sizeTilt).not.toBeNull();
    expect(r.styleTilt).not.toBeNull();
    expect(new Map(r.sizeTilt!.buckets.map((b) => [b.label, b.weight])).get(NA)).toBeCloseTo(0.9, 12);
  });

  it("the 30% guard does not count Unknown / Unclassified as classified", () => {
    const unc = sec("ZZUNC", {});
    hold(A, unc, 8, 100); // 800 with nothing on file
    const tsy = sec("ZZTSY", { type: "Bond", fund: "US Treasury", geo: "US", maturity: "2099-01-15" });
    hold(A, tsy, 100, 100); // 100 Not applicable
    const stk = sec("ZZSTK", { size: "Large Cap", style: "Growth", geo: "US" });
    hold(A, stk, 1, 100); // 100 classified
    const r = computeFactorAnalysis(db);
    // 200 of 1000 classified: under 30%, no tilt.
    expect(r.sizeTilt).toBeNull();
    expect(r.styleTilt).toBeNull();
  });
});

describe("R4: Sector own bucket on the Breakdown, its drawer and the tilt", () => {
  it("one Fixed Income row, no US Treasury row; a bond with a stored sector keeps it; the cash fund is Cash-equivalent funds", () => {
    seedBook();
    const sector = getAllocationByDimension(db, "sector");
    expect(row(sector, "US Treasury")).toBeUndefined();
    const fi = row(sector, "Fixed Income")!;
    expect(cents(fi.total_market_value)).toBe(cents(1980 + 500 + 150));
    expect(drawer("sector", "Fixed Income").map((r) => r.symbol).sort()).toEqual(["ZZBND", "ZZBOPT", "ZZTSY"]);
    expect(drawer("sector", "Utilities").map((r) => r.symbol)).toEqual(["ZZCORP"]);
    // The cash fund's cached Financials weight is never read.
    const cash = row(sector, ANALYSIS_CASH_FUNDS_SECTOR)!;
    expect(cents(cash.total_market_value)).toBe(cents(300));
    expect(cash.position_count).toBe(1);
    expect(cents(row(sector, "Financials")!.total_market_value)).toBe(cents(-160));
    expect(drawer("sector", ANALYSIS_CASH_FUNDS_SECTOR).map((r) => r.symbol)).toEqual(["ZZMMF"]);
    expect(drawer("sector", "Financials").map((r) => r.symbol)).toEqual(["ZZSHT"]);
  });

  it("the Sector tilt uses the same buckets: Fixed Income and Cash-equivalent funds, no US Treasury", () => {
    seedBook();
    const tilt = new Map(computeFactorAnalysis(db).sectorTilt!.buckets.map((b) => [b.label, b.weight]));
    expect(tilt.has("US Treasury")).toBe(false);
    expect(tilt.get("Fixed Income")).toBeCloseTo((1980 + 500 + 150) / 5430, 12);
    expect(tilt.get(ANALYSIS_CASH_FUNDS_SECTOR)).toBeCloseTo(300 / 5430, 12);
    // Only the short was Financials, and the tilt is long only.
    expect(tilt.has("Financials")).toBe(false);
  });

  it("the cash fund with cached weights is one part on all three surfaces, also when it is the only holding", () => {
    const mmf = sec("ZZMMF", { type: "Mutual Fund", fund: "Money Market" });
    hold(A, mmf, 500, 1);
    weights("ZZMMF", [
      ["Financials", 60],
      ["Government", 40],
    ]);
    const sector = getAllocationByDimension(db, "sector");
    expect(sector.map((r) => r.group_name)).toEqual([ANALYSIS_CASH_FUNDS_SECTOR]);
    expect(drawer("sector", ANALYSIS_CASH_FUNDS_SECTOR).map((r) => r.marketValue)).toEqual([500]);
    const tilt = computeFactorAnalysis(db).sectorTilt!;
    expect(tilt.buckets).toEqual([{ label: ANALYSIS_CASH_FUNDS_SECTOR, weight: 1 }]);
  });
});

describe("R5: company-business factors read Not applicable for fixed income and cash (display)", () => {
  it("AI exposure: bonds and cash leave their stored No / Low buckets for Not applicable; the drawer matches", () => {
    seedBook();
    const ai = getAllocationByDimension(db, "ai_exposure");
    const na = row(ai, NA)!;
    expect(na.position_count).toBe(5);
    expect(cents(na.total_market_value)).toBe(cents(FI_VALUE));
    expect(row(ai, "No")).toBeUndefined(); // only bonds carried "No"
    expect(drawer("ai_exposure", "Low").map((r) => r.symbol)).toEqual(["ZZSHT"]); // the cash fund is gone
    expect(drawer("ai_exposure", "High").map((r) => r.symbol).sort()).toEqual(["ZZOPT", "ZZSTK"]);
    expect(drawer("ai_exposure", NA).map((r) => r.symbol).sort()).toEqual(FI_SYMBOLS);
  });

  it("Rate Sensitivity is unchanged: stored levels, no Not applicable row", () => {
    seedBook();
    const rate = getAllocationByDimension(db, "interest_rate_sensitive");
    expect(row(rate, NA)).toBeUndefined();
    expect(drawer("interest_rate_sensitive", "High").map((r) => r.symbol).sort()).toEqual(["ZZBND", "ZZBOPT", "ZZTSY"]);
    expect(drawer("interest_rate_sensitive", "Low").map((r) => r.symbol).sort()).toEqual([
      "ZZEQ",
      "ZZMMF",
      "ZZOPT",
      "ZZSTK",
    ]);
  });

  it("the heatmap keeps stored levels and flags the rows; the drawer's tags show the display level", () => {
    seedBook();
    const heat = new Map(getFactorHeatmap(db).map((r) => [r.symbol, r]));
    expect(heat.get("ZZTSY")!.ai_exposure).toBe("No");
    expect(heat.get("ZZTSY")!.growth_vs_value).toBe("Value");
    expect(heat.get("ZZTSY")!.factor_not_applicable).toBe(true);
    expect(heat.get("ZZMMF")!.factor_not_applicable).toBe(true);
    expect(heat.get("ZZBOPT")!.factor_not_applicable).toBe(true);
    expect(heat.get("ZZBOPT")!.interest_rate_sensitive).toBe("High"); // inherited, stored
    expect(heat.get("ZZSTK")!.factor_not_applicable).toBe(false);
    expect(heat.get("ZZOPT")!.factor_not_applicable).toBe(false);

    const tsyTags = drawer("interest_rate_sensitive", "High").find((r) => r.symbol === "ZZTSY")!.factors;
    expect(tsyTags.interest_rate_sensitive).toBe("High");
    expect(tsyTags.international_exposure).toBe("Low");
    expect(tsyTags.ai_exposure).toBe(NA);
    expect(tsyTags.growth_vs_value).toBe(NA);
    expect(tsyTags.tariff_exposure).toBe(NA);
    expect(tsyTags.crypto_adjacent).toBe(NA);
    expect(tsyTags.geopolitical_onshoring).toBe(NA);
    expect(tsyTags.cyclical).toBeUndefined(); // nothing stored, no tag
    const stkTags = drawer("ai_exposure", "High").find((r) => r.symbol === "ZZSTK")!.factors;
    expect(stkTags.ai_exposure).toBe("High");
  });
});

describe("conservation: relabelling moves no value and no exposure", () => {
  const CHANGED: AllocationDimension[] = [
    "market_cap_category",
    "style",
    "geography",
    "sector",
    "ai_exposure",
    "growth_vs_value",
    "tariff_exposure",
    "geopolitical_onshoring",
    "crypto_adjacent",
    "interest_rate_sensitive",
  ];

  function totals(rows: AllocationEntry[]) {
    return {
      value: cents(rows.reduce((s, r) => s + r.total_market_value, 0)),
      exposure: cents(rows.reduce((s, r) => s + r.net_exposure, 0)),
    };
  }

  for (const scope of [undefined, [A], [B], [A, B]] as Array<number[] | undefined>) {
    it(`every changed dimension sums to the unchanged security-type totals, scope ${JSON.stringify(scope ?? "all")}`, () => {
      seedBook();
      const reference = totals(getAllocationByDimension(db, "security_type", scope));
      if (scope === undefined) expect(reference.value).toBe(cents(BOOK_TOTAL));
      for (const dimension of CHANGED) {
        expect(totals(getAllocationByDimension(db, dimension, scope)), dimension).toEqual(reference);
      }
    });

    it(`every bucket's drawer lists exactly its rows and its total, scope ${JSON.stringify(scope ?? "all")}`, () => {
      seedBook();
      for (const dimension of CHANGED) {
        for (const bucket of getAllocationByDimension(db, dimension, scope)) {
          const panel = drawer(dimension, bucket.group_name, scope);
          const label = `${dimension} / ${bucket.group_name}`;
          expect(panel.length, label).toBe(bucket.position_count);
          expect(new Set(panel.map((r) => r.securityId)).size, label).toBe(panel.length);
          expect(cents(panel.reduce((s, r) => s + r.marketValue, 0)), label).toBe(cents(bucket.total_market_value));
        }
      }
    });
  }

  it("the unpriced option really carries exposure (the fixture exercises the zero-value branch)", () => {
    seedBook();
    const sector = getAllocationByDimension(db, "sector", [A]);
    const tech = row(sector, "Technology")!;
    // ZZSTK 1000 + ZZEQ's 200; the call adds exposure but no value.
    expect(cents(tech.total_market_value)).toBe(cents(1200));
    expect(tech.net_exposure).toBeGreaterThan(1200);
    expect(drawer("sector", "Technology", [A]).map((r) => r.symbol).sort()).toEqual(["ZZEQ", "ZZOPT", "ZZSTK"]);
  });

  it("an empty scope reads nothing on every surface", () => {
    seedBook();
    for (const dimension of CHANGED) {
      expect(getAllocationByDimension(db, dimension, []), dimension).toEqual([]);
      expect(drawer(dimension, NA, []), dimension).toEqual([]);
    }
    expect(drawer("sector", "Fixed Income", [])).toEqual([]);
    expect(getFactorHeatmap(db, [])).toEqual([]);
    const r = computeFactorAnalysis(db, { accountIds: [] });
    expect([r.sizeTilt, r.styleTilt, r.sectorTilt, r.geographyTilt]).toEqual([null, null, null, null]);
  });
});
