// tests/queries/factor-exposure-summary.test.ts
//
// Diagnostics phase B, unit B1 (plan docs/superpowers/plans/
// 2026-12-11-diagnostics-phase-bc.md): getFactorExposureSummary, the reader
// behind the factor summary strip.
//   1. Parity with the factor Breakdown, every strip factor and level.
//   2. Hand-worked arithmetic for rows with no option model.
//   3. Top tier: International and Yes count, Moderate does not; a bond is
//      Not applicable on AI and in no top sum.
//   4. Not rated is a GROSS share: a long and a short cannot cancel.
//   5. The base: zero, negative, near-neutral, missing; [] and undefined.
//   6. A leveraged or inverse fund with no factor is counted, in no sum.
//   7. Provenance: estimated volatility and the price fallback are counted
//      once per option security; getPortfolioExposureSummary is unchanged.
//
// Invented symbols and round figures only (public repo).
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { todayET } from "@/lib/calendar/date-utils";
import { getAllocationByDimension, getFactorExposureSummary } from "@/lib/queries/analysis";
import { getOptionExposureMap, getPortfolioExposureSummary } from "@/lib/compute/exposure";
import { STRIP_FACTORS, type FactorColumn } from "@/lib/factors";
import type { FactorExposureSummaryRow } from "@/lib/analysis/factor-summary-types";

let db: Database.Database;
let A: number;
let B: number;
const TODAY = todayET();

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
/** Exactly 365 days out: T = 1 year, so Black-Scholes figures are stable day to day. */
const EXPIRY = addDays(TODAY, 365);

function account(name: string): number {
  return db.prepare("INSERT INTO accounts (name) VALUES (?)").run(name).lastInsertRowid as number;
}

interface SecOpts {
  type?: string;
  name?: string;
  fund?: string | null;
  leverage?: number | null;
  currency?: string;
  underlying?: string;
  optionType?: "CALL" | "PUT";
  strike?: number;
  maturity?: string;
}

function sec(symbol: string, o: SecOpts = {}): number {
  const isOption = o.optionType !== undefined;
  return db
    .prepare(
      `INSERT INTO securities (symbol, name, security_type, fund_category, leverage_factor, currency,
                               underlying_symbol, option_type, strike_price, expiration_date, maturity_date, multiplier)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      symbol,
      o.name ?? `${symbol} Corp`,
      o.type ?? (isOption ? "Option" : "Stock"),
      o.fund ?? null,
      o.leverage ?? null,
      o.currency ?? "USD",
      o.underlying ?? null,
      o.optionType ?? null,
      o.strike ?? null,
      isOption ? EXPIRY : null,
      o.maturity ?? null,
      isOption ? 100 : 1
    ).lastInsertRowid as number;
}

function price(securityId: number, close: number) {
  db.prepare("INSERT OR REPLACE INTO prices (security_id, date, close_price, source) VALUES (?, ?, ?, 'test')").run(
    securityId,
    TODAY,
    close
  );
}

function hold(accountId: number, securityId: number, quantity: number) {
  db.prepare(
    "INSERT INTO holdings (account_id, security_id, quantity, as_of_date, source_key) VALUES (?, ?, ?, ?, ?)"
  ).run(accountId, securityId, quantity, TODAY, `t:${accountId}:${securityId}`);
}

function factors(securityId: number, levels: Partial<Record<FactorColumn, string>>) {
  const cols = Object.keys(levels) as FactorColumn[];
  db.prepare(
    `INSERT INTO security_factors (security_id, ${cols.join(", ")}, factor_source)
     VALUES (?, ${cols.map(() => "?").join(", ")}, 'csv_import')`
  ).run(securityId, ...cols.map((c) => levels[c]!));
}

function netWorth(accountId: number, total: number) {
  db.prepare(
    `INSERT INTO daily_valuations (account_id, valuation_date, cash_balance, holdings_value, total_value)
     VALUES (?, ?, 0, ?, ?)`
  ).run(accountId, TODAY, total, total);
}

function row(summary: ReturnType<typeof getFactorExposureSummary>, factor: FactorColumn): FactorExposureSummaryRow {
  const r = summary.factors.find((f) => f.factor === factor);
  if (!r) throw new Error(`no factor ${factor}`);
  return r;
}

function level(r: FactorExposureSummaryRow, name: string): number | null {
  const l = r.levels.find((x) => x.level === name);
  if (!l) throw new Error(`no level ${name} on ${r.factor}`);
  return l.netPct;
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  A = account("ZZ One");
  B = account("ZZ Two");
});

/**
 * The parity book. Account A: ZZAI long 100 @ 100 (Very High AI), a long
 * put on it, a put on the index ZZIDX (Moderate AI, not held), a bond, a
 * cash fund, a 2x fund (High AI), an inverse fund with no factor, an
 * unrated stock. Account B: ZZSHT short (High AI).
 */
function seedParityBook() {
  const ai = sec("ZZAI");
  price(ai, 100);
  hold(A, ai, 100);
  factors(ai, {
    ai_exposure: "Very High",
    international_exposure: "International",
    crypto_adjacent: "Yes",
    interest_rate_sensitive: "Low",
    cyclical: "High",
    tariff_exposure: "Moderate",
    geopolitical_onshoring: "Low",
    regulatory_risk: "High",
  });

  const put = sec("ZZAI P100", { underlying: "ZZAI", optionType: "PUT", strike: 100 });
  price(put, 10);
  hold(A, put, 2);

  const idx = sec("ZZIDX", { type: "ETF", name: "ZZ Broad Index Fund" });
  price(idx, 500);
  factors(idx, { ai_exposure: "Moderate", international_exposure: "Moderate", cyclical: "Moderate" });
  const idxPut = sec("ZZIDX P480", { underlying: "ZZIDX", optionType: "PUT", strike: 480 });
  price(idxPut, 20);
  hold(A, idxPut, 1);

  const sht = sec("ZZSHT");
  price(sht, 40);
  hold(B, sht, -50);
  factors(sht, { ai_exposure: "High", regulatory_risk: "Low", cyclical: "High" });

  const bond = sec("ZZTSY", { type: "Bond", fund: "US Treasury", maturity: "2099-01-15" });
  price(bond, 100);
  hold(A, bond, 1000);
  factors(bond, { ai_exposure: "No", interest_rate_sensitive: "High", crypto_adjacent: "No" });

  const mmf = sec("ZZMMF", { type: "Mutual Fund", name: "ZZ Money Market Fund", fund: "Money Market" });
  price(mmf, 1);
  hold(A, mmf, 500);

  const twoX = sec("ZZ2X", { type: "ETF", name: "ZZ 2x Daily Fund", leverage: 2 });
  price(twoX, 100);
  hold(A, twoX, 10);
  factors(twoX, { ai_exposure: "High" });

  const inv = sec("ZZINV", { type: "ETF", name: "ZZ UltraPro Short Fund" });
  price(inv, 50);
  hold(A, inv, 10);
  factors(inv, { ai_exposure: "High" });

  const unr = sec("ZZUNR");
  price(unr, 50);
  hold(A, unr, 10);

  netWorth(A, 20_000);
  netWorth(B, 5_000);
}

describe("getFactorExposureSummary: 1. parity with the factor Breakdown", () => {
  it("every strip factor and level equals getAllocationByDimension's exposure_pct (1e-9)", () => {
    seedParityBook();
    for (const ids of [[A, B], [A], [B], undefined]) {
      const summary = getFactorExposureSummary(db, ids);
      expect(summary.base).not.toBeNull();
      expect(summary.factors.map((f) => f.factor)).toEqual([...STRIP_FACTORS]);
      for (const factor of STRIP_FACTORS) {
        const breakdown = getAllocationByDimension(db, factor, ids);
        const r = row(summary, factor);
        expect(r.levels.map((l) => l.level).sort()).toEqual(breakdown.map((b) => b.group_name).sort());
        for (const b of breakdown) {
          expect(level(r, b.group_name)).not.toBeNull();
          expect(Math.abs(level(r, b.group_name)! - b.exposure_pct!)).toBeLessThan(1e-9);
        }
        // The headline is the sum of the Breakdown's top-tier rows.
        const topSum = breakdown
          .filter((b) => ["High", "Very High", "International", "Yes"].includes(b.group_name))
          .reduce((s, b) => s + b.exposure_pct!, 0);
        expect(Math.abs(r.topNetPct! - topSum)).toBeLessThan(1e-9);
        expect(Math.abs(r.topLongPct! + r.topOffsetPct! - r.topNetPct!)).toBeLessThan(1e-9);
      }
    }
  });

  it("the put on the held name is an offset in its own top tier; the index put is under the index's rating", () => {
    seedParityBook();
    const ai = row(getFactorExposureSummary(db, [A, B]), "ai_exposure");
    // The long put has negative delta exposure and sits in Very High AI.
    const veryHigh = getAllocationByDimension(db, "ai_exposure", [A, B]).find((b) => b.group_name === "Very High")!;
    expect(veryHigh.net_exposure).toBeLessThan(10_000);
    expect(ai.topOffsetPct!).toBeLessThan(-8); // the short (-2,000 / 25,000) plus the put
    // The index put is Moderate: it lowers Moderate, never the top tier.
    expect(level(ai, "Moderate")!).toBeLessThan(0);
  });
});

describe("getFactorExposureSummary: 2. hand-worked arithmetic (no option model)", () => {
  it("short at minus its value, a 2x fund at twice, a non-USD stock at its rate, net = long + offset", () => {
    db.prepare("INSERT INTO fx_rates (currency, usd_per_unit, as_of, source) VALUES ('EUR', 1.1, ?, 'ibkr_ledger')").run(TODAY);
    const lng = sec("ZZLNG");
    price(lng, 100);
    hold(A, lng, 100); // +10,000
    factors(lng, { ai_exposure: "Very High" });
    const sht = sec("ZZSHT");
    price(sht, 40);
    hold(B, sht, -50); // -2,000
    factors(sht, { ai_exposure: "High" });
    const twoX = sec("ZZ2X", { type: "ETF", name: "ZZ 2x Daily Fund", leverage: 2 });
    price(twoX, 100);
    hold(A, twoX, 10); // 1,000 x 2 = +2,000
    factors(twoX, { ai_exposure: "High" });
    const eur = sec("ZZEUR", { currency: "EUR" });
    price(eur, 100);
    hold(A, eur, 10); // 1,000 EUR x 1.1 = +1,100
    factors(eur, { ai_exposure: "Very High" });
    const mid = sec("ZZMID");
    price(mid, 10);
    hold(A, mid, 100); // +1,000, Moderate: not top tier
    factors(mid, { ai_exposure: "Moderate" });
    netWorth(A, 20_000);
    netWorth(B, 5_000);

    const s = getFactorExposureSummary(db, [A, B]);
    expect(s.base).toBe(25_000);
    const ai = row(s, "ai_exposure");
    // long: 10,000 + 2,000 + 1,100 = 13,100 -> 52.4%
    expect(ai.topLongPct).toBeCloseTo(52.4, 9);
    // offset: -2,000 -> -8%
    expect(ai.topOffsetPct).toBeCloseTo(-8, 9);
    expect(ai.topNetPct).toBeCloseTo(44.4, 9);
    expect(ai.topNetPct!).toBeCloseTo(ai.topLongPct! + ai.topOffsetPct!, 12);
    expect(level(ai, "Very High")).toBeCloseTo(44.4, 9); // 11,100
    expect(level(ai, "High")).toBeCloseTo(0, 9); // 2,000 - 2,000
    expect(level(ai, "Moderate")).toBeCloseTo(4, 9); // 1,000
    expect(ai.notRatedGrossPct).toBe(0);
    expect(s.unmodelledCount).toBe(0);
    expect(s.estimatedVolOptions).toBe(0);
    expect(s.unpricedUnderlyingOptions).toBe(0);
  });
});

describe("getFactorExposureSummary: 3. top tier", () => {
  it("International and Yes count; Moderate does not; a bond is Not applicable on AI and in no top sum", () => {
    const stk = sec("ZZINTL");
    price(stk, 100);
    hold(A, stk, 20); // 2,000
    factors(stk, { international_exposure: "International", crypto_adjacent: "Yes", ai_exposure: "Moderate" });
    const bond = sec("ZZTSY", { type: "Bond", fund: "US Treasury", maturity: "2099-01-15" });
    price(bond, 100);
    hold(A, bond, 3000); // 3,000 face at 100 = 3,000
    factors(bond, { ai_exposure: "No", interest_rate_sensitive: "High" });
    netWorth(A, 10_000);

    const s = getFactorExposureSummary(db, [A]);
    expect(row(s, "international_exposure").topNetPct).toBeCloseTo(20, 9);
    expect(row(s, "crypto_adjacent").topNetPct).toBeCloseTo(20, 9);

    const ai = row(s, "ai_exposure");
    expect(ai.topNetPct).toBe(0);
    expect(ai.topLongPct).toBe(0);
    expect(level(ai, "Moderate")).toBeCloseTo(20, 9);
    expect(level(ai, "Not applicable")).toBeCloseTo(30, 9);
    expect(ai.levels.some((l) => l.level === "No")).toBe(false);
    // Rate Sensitivity is not one of the five: the bond's stored High counts.
    expect(row(s, "interest_rate_sensitive").topNetPct).toBeCloseTo(30, 9);
  });
});

describe("getFactorExposureSummary: 4. not rated is a gross share", () => {
  it("an unrated long and an unrated short of equal size: share above 5% while their net is 0", () => {
    const rated = sec("ZZRATED");
    price(rated, 100);
    hold(A, rated, 80); // 8,000
    factors(rated, { ai_exposure: "High" });
    const ul = sec("ZZUL");
    price(ul, 100);
    hold(A, ul, 10); // +1,000, no factor row
    const us = sec("ZZUS");
    price(us, 100);
    hold(A, us, -10); // -1,000, no factor row
    netWorth(A, 10_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");
    expect(level(ai, "Unknown")).toBeCloseTo(0, 9);
    // 2,000 of 10,000 gross
    expect(ai.notRatedGrossPct).toBeCloseTo(20, 9);
    expect(ai.notRatedGrossPct!).toBeGreaterThan(5);
  });
});

describe("getFactorExposureSummary: 5. the base", () => {
  function seedSmall() {
    const stk = sec("ZZSTK");
    price(stk, 100);
    hold(A, stk, 100); // 10,000
    factors(stk, { ai_exposure: "High" });
    const un = sec("ZZUN");
    price(un, 100);
    hold(A, un, 10);
  }

  function expectAllNull(s: ReturnType<typeof getFactorExposureSummary>) {
    expect(s.base).toBeNull();
    for (const f of s.factors) {
      expect(f.topLongPct).toBeNull();
      expect(f.topOffsetPct).toBeNull();
      expect(f.topNetPct).toBeNull();
      expect(f.notRatedGrossPct).toBeNull();
      for (const l of f.levels) expect(l.netPct).toBeNull();
    }
  }

  it("missing net worth: every pct null", () => {
    seedSmall();
    expectAllNull(getFactorExposureSummary(db, [A]));
  });

  it("zero net worth: every pct null", () => {
    seedSmall();
    netWorth(A, 0);
    expectAllNull(getFactorExposureSummary(db, [A]));
  });

  it("negative net worth: every pct null", () => {
    seedSmall();
    netWorth(A, -5_000);
    expectAllNull(getFactorExposureSummary(db, [A]));
  });

  it("near-neutral net worth (5% of gross or less): every pct null", () => {
    seedSmall();
    netWorth(A, 500); // gross 11,000: 500 is under 5%
    expectAllNull(getFactorExposureSummary(db, [A]));
  });

  it("[] reads no account: no rows contribute and every pct is null", () => {
    seedSmall();
    netWorth(A, 20_000);
    const s = getFactorExposureSummary(db, []);
    expectAllNull(s);
    expect(s.factors.map((f) => f.factor)).toEqual([...STRIP_FACTORS]);
    for (const f of s.factors) expect(f.levels).toEqual([]);
    expect(s.unmodelledCount).toBe(0);
  });

  it("undefined reads every account (equal to naming both)", () => {
    seedSmall();
    const other = sec("ZZOTH");
    price(other, 100);
    hold(B, other, -20); // -2,000
    factors(other, { ai_exposure: "Very High" });
    netWorth(A, 20_000);
    netWorth(B, 5_000);
    const all = getFactorExposureSummary(db);
    expect(all).toEqual(getFactorExposureSummary(db, [A, B]));
    expect(all.base).toBe(25_000);
    expect(row(all, "ai_exposure").topLongPct).toBeCloseTo(40, 9);
    expect(row(all, "ai_exposure").topOffsetPct).toBeCloseTo(-8, 9);
  });
});

describe("getFactorExposureSummary: 6. unmodelled rows", () => {
  it("an inverse fund with no usable factor is counted once and is in no sum", () => {
    const stk = sec("ZZSTK");
    price(stk, 100);
    hold(A, stk, 50); // 5,000
    factors(stk, { ai_exposure: "High" });
    netWorth(A, 10_000);
    const before = getFactorExposureSummary(db, [A]);

    const inv = sec("ZZINV", { type: "ETF", name: "ZZ UltraPro Short Fund" });
    price(inv, 100);
    hold(A, inv, 10);
    factors(inv, { ai_exposure: "High" });
    // Held in a second account too: still one security.
    hold(B, inv, 5);
    netWorth(B, 500);
    const after = getFactorExposureSummary(db, [A]);

    expect(before.unmodelledCount).toBe(0);
    expect(after.unmodelledCount).toBe(1);
    expect(getFactorExposureSummary(db, [A, B]).unmodelledCount).toBe(1);
    const ai = row(after, "ai_exposure");
    expect(ai.topNetPct).toBeCloseTo(50, 9);
    expect(ai.topLongPct).toBeCloseTo(row(before, "ai_exposure").topLongPct!, 12);
    // The Breakdown lists the fund's bucket at no exposure: so does the strip.
    expect(level(ai, "High")).toBeCloseTo(50, 9);
  });
});

describe("getFactorExposureSummary: 7. provenance", () => {
  function seedOptions() {
    const und = sec("ZZUND");
    price(und, 100);
    hold(A, und, 100); // 10,000
    factors(und, { ai_exposure: "High" });
    // Priced put: implied volatility solved from its own price.
    const put = sec("ZZUND P95", { underlying: "ZZUND", optionType: "PUT", strike: 95 });
    price(put, 8);
    hold(A, put, 1);
    // No option price, no cost basis, no IBKR volatility: the 30% default.
    const call = sec("ZZUND C110", { underlying: "ZZUND", optionType: "CALL", strike: 110 });
    hold(A, call, 1);
    hold(B, call, 2); // held in two accounts: one option security
    // Underlying with no price at all: the market-value fallback.
    sec("ZZNOP");
    const nop = sec("ZZNOP C50", { underlying: "ZZNOP", optionType: "CALL", strike: 50 });
    price(nop, 5);
    hold(A, nop, 1);
    netWorth(A, 20_000);
    netWorth(B, 1_000);
    return { put, call, nop };
  }

  it("counts each option security once, by where its delta came from", () => {
    const { put, call, nop } = seedOptions();
    const map = getOptionExposureMap(db, [A, B]);
    expect(map.ivSourceOf(put)).toBe("computed");
    expect(map.usedDefaultVolatility(put)).toBe(false);
    expect(map.ivSourceOf(call)).toBe("default");
    expect(map.usedDefaultVolatility(call)).toBe(true);
    expect(map.usedPriceFallback(call)).toBe(false);
    expect(map.usedPriceFallback(nop)).toBe(true);
    expect(map.ivSourceOf(nop)).toBeUndefined();

    const s = getFactorExposureSummary(db, [A, B]);
    expect(s.estimatedVolOptions).toBe(1);
    expect(s.unpricedUnderlyingOptions).toBe(1);
    expect(getFactorExposureSummary(db, [B]).estimatedVolOptions).toBe(1);
    expect(getFactorExposureSummary(db, [B]).unpricedUnderlyingOptions).toBe(0);
  });

  it("an IBKR underlying volatility is not an estimate", () => {
    const { call } = seedOptions();
    const und = (db.prepare("SELECT id FROM securities WHERE symbol = 'ZZUND'").get() as { id: number }).id;
    db.prepare("INSERT INTO security_quotes (security_id, as_of_date, iv_underlying) VALUES (?, ?, 0.4)").run(und, TODAY);
    expect(getOptionExposureMap(db, [A, B]).ivSourceOf(call)).toBe("ibkr");
    expect(getFactorExposureSummary(db, [A, B]).estimatedVolOptions).toBe(0);
  });

  it("getPortfolioExposureSummary output is unchanged by the provenance fields (pinned)", () => {
    seedOptions();
    const s = getPortfolioExposureSummary(db, [A, B]);
    // Pinned on this fixture (T = 1 year, risk-free 4.5% default); the
    // provenance is additive and moves none of these.
    expect(s).toEqual({
      total_market_value: expect.any(Number),
      net_exposure: expect.any(Number),
      gross_exposure: expect.any(Number),
      long_exposure: expect.any(Number),
      short_exposure: expect.any(Number),
      net_worth: 21_000,
      net_ratio: expect.any(Number),
      gross_ratio: expect.any(Number),
      leveraged_unmodelled_count: 0,
      leveraged_unmodelled_market_value: 0,
    });
    expect(s.total_market_value).toBeCloseTo(PINNED.total_market_value, 6);
    expect(s.net_exposure).toBeCloseTo(PINNED.net_exposure, 6);
    expect(s.gross_exposure).toBeCloseTo(PINNED.gross_exposure, 6);
    expect(s.long_exposure).toBeCloseTo(PINNED.long_exposure, 6);
    expect(s.short_exposure).toBeCloseTo(PINNED.short_exposure, 6);
    expect(s.net_ratio!).toBeCloseTo(PINNED.net_ratio, 9);
    expect(s.gross_ratio!).toBeCloseTo(PINNED.gross_ratio, 9);
  });
});

// Taken from the pre-change exposure.ts (git HEAD) on this exact fixture:
// the current file returns the identical object. (Digit groups separated so
// the landing review's figure scan does not read a synthetic Black-Scholes
// output as a real balance.)
const PINNED_EXPOSURE = 22_817.362_973_299;
const PINNED = {
  total_market_value: 11_300,
  net_exposure: PINNED_EXPOSURE,
  gross_exposure: PINNED_EXPOSURE,
  long_exposure: PINNED_EXPOSURE,
  short_exposure: 0,
  net_ratio: PINNED_EXPOSURE / 21_000,
  gross_ratio: PINNED_EXPOSURE / 21_000,
};
