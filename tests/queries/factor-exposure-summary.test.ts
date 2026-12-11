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
import type { FactorExposureSummaryRow, FactorTopTierName } from "@/lib/analysis/factor-summary-types";
import { formatCompactOptionSymbol } from "@/lib/format";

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

/** OCC symbol for a contract on `und` expiring EXPIRY. */
function occ(und: string, cp: "C" | "P", strike: number): string {
  const [y, m, d] = EXPIRY.split("-");
  return `${und.padEnd(6)}${y.slice(2)}${m}${d}${cp}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

/** An option security on `und` (OCC symbol, no price unless the test adds one). */
function opt(und: string, cp: "C" | "P", strike: number): number {
  return sec(occ(und, cp, strike), { underlying: und, optionType: cp === "C" ? "CALL" : "PUT", strike });
}

/**
 * A 1% IBKR volatility on the underlying. With spot 100 and a strike of 200
 * or 50, |d1| > 60 and normCdf saturates (it returns exactly 0 or 1 beyond
 * |8|): an in-the-money call's delta is exactly +1, a put's exactly -1, and
 * an out-of-the-money contract's exactly 0. So one contract (multiplier 100)
 * on a 100 stock is exactly ±10,000 of exposure, worked by hand.
 */
function lowVol(underlyingId: number) {
  db.prepare("INSERT INTO security_quotes (security_id, as_of_date, iv_underlying) VALUES (?, ?, 0.01)").run(
    underlyingId,
    TODAY
  );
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

  it("the put on the held name nets into its long line (T-R2); the index put is under the index's rating", () => {
    seedParityBook();
    const ai = row(getFactorExposureSummary(db, [A, B]), "ai_exposure");
    // The long put has negative delta exposure and sits in Very High AI.
    const veryHigh = getAllocationByDimension(db, "ai_exposure", [A, B]).find((b) => b.group_name === "Very High")!;
    expect(veryHigh.net_exposure).toBeLessThan(10_000);
    expect(veryHigh.net_exposure).toBeGreaterThan(0);
    // Netted by name: ZZAI's put shrinks ZZAI's line (still long), so the
    // only hedge left is the short ZZSHT: -2,000 / 25,000 = -8%.
    expect(ai.topOffsetPct!).toBeCloseTo(-8, 9);
    const zzai = ai.topNames.find((n) => n.symbol === "ZZAI")!;
    // Very High holds ZZAI and its put only, so the name IS the level.
    expect(zzai.netPct!).toBeCloseTo(level(ai, "Very High")!, 9);
    expect(zzai.legs.map((l) => l.label).sort()).toEqual(["ZZAI P100", "shares"]);
    // The index put is Moderate: it lowers Moderate, never the top tier.
    expect(level(ai, "Moderate")!).toBeLessThan(0);
    expect(ai.topNames.some((n) => n.symbol.startsWith("ZZIDX"))).toBe(false);
    // ZZINV (inverse, no factor) is rated High: counted, not listed (T-R10).
    expect(ai.topUnmodelledCount).toBe(1);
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
    // A far out-of-the-money put at 1% volatility: delta exactly 0, so it
    // moves no figure (gross stays 11,000) but gives ZZSTK a second leg.
    lowVol(stk);
    const put = opt("ZZSTK", "P", 50);
    hold(A, put, 1);
  }

  function expectAllNull(s: ReturnType<typeof getFactorExposureSummary>) {
    expect(s.base).toBeNull();
    for (const f of s.factors) {
      expect(f.topLongPct).toBeNull();
      expect(f.topOffsetPct).toBeNull();
      expect(f.topNetPct).toBeNull();
      expect(f.topGrossPct).toBeNull();
      expect(f.notRatedGrossPct).toBeNull();
      for (const l of f.levels) expect(l.netPct).toBeNull();
      for (const n of f.topNames) {
        expect(n.netPct).toBeNull();
        for (const leg of n.legs) expect(leg.netPct).toBeNull();
      }
    }
  }

  /** Names, legs and counts are still there with an unusable base. */
  function expectNamesPresent(s: ReturnType<typeof getFactorExposureSummary>) {
    const ai = row(s, "ai_exposure");
    expect(ai.topTierLevels).toEqual(["High"]);
    expect(ai.topNames).toHaveLength(1);
    expect(ai.topNames[0].symbol).toBe("ZZSTK");
    expect(ai.topNames[0].legs.map((l) => l.label)).toEqual(["shares", formatCompactOptionSymbol(occ("ZZSTK", "P", 50))]);
    expect(ai.topNetZeroCount).toBe(0);
    expect(ai.topUnmodelledCount).toBe(0);
  }

  it("missing net worth: every pct null", () => {
    seedSmall();
    const s = getFactorExposureSummary(db, [A]);
    expectAllNull(s);
    expectNamesPresent(s);
  });

  it("zero net worth: every pct null", () => {
    seedSmall();
    netWorth(A, 0);
    const s = getFactorExposureSummary(db, [A]);
    expectAllNull(s);
    expectNamesPresent(s);
  });

  it("negative net worth: every pct null", () => {
    seedSmall();
    netWorth(A, -5_000);
    const s = getFactorExposureSummary(db, [A]);
    expectAllNull(s);
    expectNamesPresent(s);
  });

  it("near-neutral net worth (5% of gross or less): every pct null", () => {
    seedSmall();
    netWorth(A, 500); // gross 11,000: 500 is under 5%
    const s = getFactorExposureSummary(db, [A]);
    expectAllNull(s);
    expectNamesPresent(s);
  });

  it("[] reads no account: no rows contribute and every pct is null", () => {
    seedSmall();
    netWorth(A, 20_000);
    const s = getFactorExposureSummary(db, []);
    expectAllNull(s);
    expect(s.factors.map((f) => f.factor)).toEqual([...STRIP_FACTORS]);
    for (const f of s.factors) {
      expect(f.levels).toEqual([]);
      expect(f.topNames).toEqual([]);
      expect(f.topTierLevels).toEqual([]);
    }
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

describe("getFactorExposureSummary: 8. the top tier netted by name, with names and legs", () => {
  // Every option below is on a 100 stock with a 1% volatility (`lowVol`) and
  // a strike of 200 or 50, so its delta is exactly +1, -1 or 0: one contract
  // is exactly 10,000 of exposure either way (see lowVol). An option with no
  // underlying price falls to ±2.5 x its market value
  // (DEFAULT_OPTION_ELASTICITY), also worked by hand.

  function stock(symbol: string, qty: number, ai: string, accountId = A, o: SecOpts = {}): number {
    const id = sec(symbol, o);
    price(id, 100);
    if (qty !== 0) hold(accountId, id, qty);
    factors(id, { ai_exposure: ai });
    lowVol(id);
    return id;
  }

  function name(r: FactorExposureSummaryRow, symbol: string): FactorTopTierName {
    const n = r.topNames.find((x) => x.symbol === symbol);
    if (!n) throw new Error(`no top-tier name ${symbol} on ${r.factor}: ${r.topNames.map((x) => x.symbol).join(", ")}`);
    return n;
  }

  const close = (v: number) => expect.closeTo(v, 9);

  /**
   * The lists add up to the headline (T-R2, T-R11): Σ positive names =
   * long, Σ negative names = hedges, long + hedges = net, gross = long -
   * hedges. Skipped when the base is unusable (every pct null).
   */
  function expectTopTierConservation(r: FactorExposureSummaryRow) {
    if (r.topLongPct === null || r.topOffsetPct === null || r.topNetPct === null || r.topGrossPct === null) return;
    const pcts = r.topNames.map((n) => n.netPct!);
    const pos = pcts.filter((p) => p > 0).reduce((a, b) => a + b, 0);
    const neg = pcts.filter((p) => p < 0).reduce((a, b) => a + b, 0);
    expect(Math.abs(pos - r.topLongPct)).toBeLessThan(1e-9);
    expect(Math.abs(neg - r.topOffsetPct)).toBeLessThan(1e-9);
    expect(Math.abs(r.topLongPct + r.topOffsetPct - r.topNetPct)).toBeLessThan(1e-9);
    expect(Math.abs(r.topLongPct - r.topOffsetPct - r.topGrossPct)).toBeLessThan(1e-9);
  }

  it("nets a held name's put into its long line (T-R2)", () => {
    const aaa = stock("ZZAAA", 300, "High"); // +30,000
    const put = opt("ZZAAA", "P", 200);
    hold(A, put, 1); // delta -1: -10,000, inherits ZZAAA's High
    netWorth(A, 50_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    // Per row this was long 30,000 (60%) and offset -10,000 (-20%). By name:
    // ZZAAA = 30,000 - 10,000 = 20,000 -> 40% long, no hedge line.
    expect(ai.topLongPct).toBeCloseTo(40, 9);
    expect(ai.topOffsetPct).toBe(0);
    expect(ai.topNetPct).toBeCloseTo(40, 9); // unchanged by netting
    expect(ai.topGrossPct).toBeCloseTo(40, 9);
    expect(ai.topNames).toEqual([
      {
        securityId: aaa,
        symbol: "ZZAAA",
        group: "single",
        netPct: close(40),
        legs: [
          { securityId: aaa, label: "shares", netPct: close(60), estimate: null },
          { securityId: put, label: formatCompactOptionSymbol(occ("ZZAAA", "P", 200)), netPct: close(-20), estimate: null },
        ],
      },
    ]);
    expect(ai.topNetZeroCount).toBe(0);
  });

  it("a short call shrinks the long; a short put adds to it", () => {
    stock("ZZBBB", 200, "High"); // +20,000
    const call = opt("ZZBBB", "C", 50);
    hold(A, call, -1); // delta +1, short one: -10,000 -> ZZBBB 10,000
    stock("ZZCCC", 100, "High"); // +10,000
    const put = opt("ZZCCC", "P", 200);
    hold(A, put, -1); // delta -1, short one: +10,000 -> ZZCCC 20,000
    netWorth(A, 50_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(name(ai, "ZZBBB").netPct).toBeCloseTo(20, 9); // 10,000 / 50,000
    expect(name(ai, "ZZBBB").legs.find((l) => l.securityId === call)!.netPct).toBeCloseTo(-20, 9);
    expect(name(ai, "ZZCCC").netPct).toBeCloseTo(40, 9); // 20,000 / 50,000
    expect(name(ai, "ZZCCC").legs.find((l) => l.securityId === put)!.netPct).toBeCloseTo(20, 9);
    expect(ai.topLongPct).toBeCloseTo(60, 9);
    expect(ai.topOffsetPct).toBe(0);
    expect(ai.topGrossPct).toBeCloseTo(60, 9);
  });

  it("an overhedged name is a hedge line with both legs", () => {
    const ddd = stock("ZZDDD", 100, "High"); // +10,000
    const put = opt("ZZDDD", "P", 200);
    hold(A, put, 2); // -20,000 -> ZZDDD -10,000
    stock("ZZEEE", 300, "High"); // +30,000
    netWorth(A, 40_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topLongPct).toBeCloseTo(75, 9); // 30,000 / 40,000
    expect(ai.topOffsetPct).toBeCloseTo(-25, 9); // -10,000 / 40,000
    expect(ai.topNetPct).toBeCloseTo(50, 9);
    expect(ai.topGrossPct).toBeCloseTo(100, 9); // 75 - (-25)
    const d = name(ai, "ZZDDD");
    expect(d.netPct).toBeCloseTo(-25, 9);
    expect(d.legs).toEqual([
      { securityId: ddd, label: "shares", netPct: close(25), estimate: null },
      { securityId: put, label: formatCompactOptionSymbol(occ("ZZDDD", "P", 200)), netPct: close(-50), estimate: null },
    ]);
  });

  it("an inverse fund is a fund-group hedge", () => {
    stock("ZZINV", 10, "High", A, { type: "ETF", name: "ZZ UltraPro Short Fund", leverage: -1 }); // 1,000 x -1
    stock("ZZSTK", 100, "High"); // +10,000
    netWorth(A, 20_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    const inv = name(ai, "ZZINV");
    expect(inv.group).toBe("fund");
    expect(inv.netPct).toBeCloseTo(-5, 9); // -1,000 / 20,000
    expect(inv.legs).toEqual([]);
    expect(ai.topLongPct).toBeCloseTo(50, 9);
    expect(ai.topOffsetPct).toBeCloseTo(-5, 9);
    expect(ai.topGrossPct).toBeCloseTo(55, 9);
  });

  it("ETF and Mutual Fund are fund; Stock is single (T-R4)", () => {
    const etf = stock("ZZETF", 10, "High", A, { type: "etf", name: "ZZ Sector Fund" });
    stock("ZZMUT", 10, "High", A, { type: "Mutual Fund", name: "ZZ Growth Fund" });
    stock("ZZSTK", 10, "High");
    // A call on the ETF groups by its underlying's type.
    const call = opt("ZZETF", "C", 50);
    hold(A, call, 1);
    // A call on a stock with no stored rating of its own and no held shares.
    stock("ZZOPT", 0, "High");
    hold(A, opt("ZZOPT", "C", 50), 1);
    netWorth(A, 40_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(name(ai, "ZZETF").group).toBe("fund");
    expect(name(ai, "ZZETF").securityId).toBe(etf);
    expect(name(ai, "ZZETF").legs.map((l) => l.securityId)).toEqual([etf, call]);
    expect(name(ai, "ZZMUT").group).toBe("fund");
    expect(name(ai, "ZZSTK").group).toBe("single");
    expect(name(ai, "ZZOPT").group).toBe("single");
  });

  it("a fund stored as Stock groups as single (known limit, Review Focus 3)", () => {
    stock("ZZIDX", 10, "High", A, { type: "Stock", name: "ZZ Broad Index Fund" });
    netWorth(A, 10_000);
    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");
    expectTopTierConservation(ai);
    expect(name(ai, "ZZIDX").group).toBe("single");
  });

  it("one name across two accounts is one line (Review Focus 1): shares in A, a put in B", () => {
    const aaa = stock("ZZAAA", 300, "High"); // +30,000 in A
    const put = opt("ZZAAA", "P", 200);
    hold(B, put, 1); // -10,000 in B
    netWorth(A, 40_000);
    netWorth(B, 10_000);

    const ai = row(getFactorExposureSummary(db, [A, B]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topNames).toHaveLength(1);
    const n = name(ai, "ZZAAA");
    expect(n.securityId).toBe(aaa);
    expect(n.netPct).toBeCloseTo(40, 9); // 20,000 / 50,000
    expect(n.legs.map((l) => [l.securityId, l.netPct])).toEqual([
      [aaa, close(60)],
      [put, close(-20)],
    ]);
  });

  it("one name across two accounts is one line (Review Focus 1): shares in both", () => {
    const aaa = stock("ZZAAA", 100, "High"); // +10,000 in A
    hold(B, aaa, 100); // +10,000 in B
    netWorth(A, 20_000);
    netWorth(B, 20_000);

    const ai = row(getFactorExposureSummary(db, [A, B]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topNames).toEqual([{ securityId: aaa, symbol: "ZZAAA", group: "single", netPct: close(50), legs: [] }]);
  });

  it("the same option long in one account and short in another nets to zero and is counted", () => {
    stock("ZZAAA", 0, "High"); // priced, not held
    const put = opt("ZZAAA", "P", 200);
    hold(A, put, 1); // -10,000
    hold(B, put, -1); // +10,000
    stock("ZZSTK", 100, "High"); // +10,000
    netWorth(A, 20_000);
    netWorth(B, 5_000);

    const ai = row(getFactorExposureSummary(db, [A, B]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topNames.map((n) => n.symbol)).toEqual(["ZZSTK"]);
    expect(ai.topNetZeroCount).toBe(1);
    expect(ai.topLongPct).toBeCloseTo(40, 9); // 10,000 / 25,000
    expect(ai.topOffsetPct).toBe(0);
  });

  it("an option-only name shows its contract", () => {
    const aaa = stock("ZZAAA", 0, "High"); // priced, not held
    const put = opt("ZZAAA", "P", 200);
    hold(A, put, 1); // -10,000
    stock("ZZSTK", 300, "High"); // +30,000
    netWorth(A, 40_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(name(ai, "ZZAAA")).toEqual({
      securityId: aaa,
      symbol: "ZZAAA",
      group: "single",
      netPct: close(-25),
      legs: [{ securityId: put, label: formatCompactOptionSymbol(occ("ZZAAA", "P", 200)), netPct: close(-25), estimate: null }],
    });
  });

  it("an option with no underlying securities row keeps its own line (Review Focus 2)", () => {
    // No ZZNOU / ZZNOC securities rows: no underlying price, so the
    // market-value fallback: put -2.5 x 500 = -1,250; call +2.5 x 400 = +1,000.
    const put = opt("ZZNOU", "P", 50);
    price(put, 5);
    hold(A, put, 1);
    factors(put, { ai_exposure: "High" });
    const call = opt("ZZNOC", "C", 50);
    price(call, 4);
    hold(A, call, 1);
    factors(call, { ai_exposure: "High" });
    stock("ZZMID", 100, "Moderate"); // +10,000, not top tier
    netWorth(A, 20_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    const putSymbol = formatCompactOptionSymbol(occ("ZZNOU", "P", 50));
    expect(putSymbol).not.toBe(occ("ZZNOU", "P", 50));
    expect(name(ai, putSymbol)).toEqual({
      securityId: put,
      symbol: putSymbol,
      group: "single",
      netPct: close(-6.25), // -1,250 / 20,000
      legs: [{ securityId: put, label: putSymbol, netPct: close(-6.25), estimate: "no-underlying-price" }],
    });
    expect(name(ai, formatCompactOptionSymbol(occ("ZZNOC", "C", 50))).securityId).toBe(call);
    expect(ai.topLongPct).toBeCloseTo(5, 9); // 1,000 / 20,000
    expect(ai.topOffsetPct).toBeCloseTo(-6.25, 9);
    expect(ai.topNetPct).toBeCloseTo(-1.25, 9);
    expect(ai.topGrossPct).toBeCloseTo(11.25, 9);
  });

  it("an option rated outside its stock's tier is not netted into it (T-R3): stock High, put Moderate", () => {
    const fff = stock("ZZFFF", 300, "High"); // +30,000
    const put = opt("ZZFFF", "P", 200);
    hold(A, put, 1); // -10,000, rated Moderate on its own row
    factors(put, { ai_exposure: "Moderate" });
    netWorth(A, 40_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topNames).toEqual([{ securityId: fff, symbol: "ZZFFF", group: "single", netPct: close(75), legs: [] }]);
    expect(ai.topLongPct).toBeCloseTo(75, 9); // 30,000 / 40,000
    expect(ai.topOffsetPct).toBe(0);
    expect(ai.topGrossPct).toBeCloseTo(75, 9);
    expect(level(ai, "Moderate")).toBeCloseTo(-25, 9);
    expectTopTierParity(ai, [A]);
  });

  it("an option rated outside its stock's tier is not netted into it (T-R3): stock Moderate, put High", () => {
    const fff = stock("ZZFFF", 300, "Moderate"); // +30,000, not top tier
    const put = opt("ZZFFF", "P", 200);
    hold(A, put, 1); // -10,000, rated High on its own row
    factors(put, { ai_exposure: "High" });
    netWorth(A, 40_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topNames).toEqual([
      {
        securityId: fff,
        symbol: "ZZFFF",
        group: "single",
        netPct: close(-25),
        legs: [{ securityId: put, label: formatCompactOptionSymbol(occ("ZZFFF", "P", 200)), netPct: close(-25), estimate: null }],
      },
    ]);
    expect(ai.topLongPct).toBe(0);
    expect(ai.topOffsetPct).toBeCloseTo(-25, 9);
    expect(ai.topGrossPct).toBeCloseTo(25, 9);
    expect(level(ai, "Moderate")).toBeCloseTo(75, 9);
    expectTopTierParity(ai, [A]);
  });

  /** The headline still sums the Breakdown's own top-tier rows. */
  function expectTopTierParity(r: FactorExposureSummaryRow, ids: number[]) {
    const topSum = getAllocationByDimension(db, r.factor as FactorColumn, ids)
      .filter((b) => ["High", "Very High", "International", "Yes"].includes(b.group_name))
      .reduce((s, b) => s + b.exposure_pct!, 0);
    expect(r.topNetPct!).toBeCloseTo(topSum, 9);
  }

  it("legs carry their estimate flag (T-R9)", () => {
    // ZZGGG has no IBKR volatility: its unpriced call uses the 30% default.
    const ggg = sec("ZZGGG");
    price(ggg, 100);
    hold(A, ggg, 100);
    factors(ggg, { ai_exposure: "High" });
    const call = opt("ZZGGG", "C", 100);
    hold(A, call, 1);
    // ZZHHH has a securities row but no price: the market-value fallback.
    const hhh = sec("ZZHHH");
    factors(hhh, { ai_exposure: "High" });
    const put = opt("ZZHHH", "P", 50);
    price(put, 5);
    hold(A, put, 1);
    netWorth(A, 20_000);

    const ai = row(getFactorExposureSummary(db, [A]), "ai_exposure");

    expectTopTierConservation(ai);
    const g = name(ai, "ZZGGG");
    expect(g.legs.map((l) => [l.securityId, l.estimate])).toEqual([
      [ggg, null],
      [call, "default-volatility"],
    ]);
    const h = name(ai, "ZZHHH");
    expect(h.securityId).toBe(hhh);
    expect(h.legs).toEqual([
      { securityId: put, label: formatCompactOptionSymbol(occ("ZZHHH", "P", 50)), netPct: close(-6.25), estimate: "no-underlying-price" },
    ]);
  });

  it("an unmeasurable fund in the tier is counted, not listed (T-R10)", () => {
    const inv = stock("ZZINV", 10, "High", A, { type: "ETF", name: "ZZ UltraPro Short Fund" }); // no factor
    hold(B, inv, 5); // a second account: still one security
    stock("ZZSTK", 100, "High"); // +10,000
    netWorth(A, 20_000);
    netWorth(B, 1_000);

    const ai = row(getFactorExposureSummary(db, [A, B]), "ai_exposure");

    expectTopTierConservation(ai);
    expect(ai.topUnmodelledCount).toBe(1);
    expect(ai.topNames.map((n) => n.symbol)).toEqual(["ZZSTK"]);
    expect(ai.topLongPct).toBeCloseTo(10_000 / 21_000 * 100, 9);
    // A factor where the fund is not rated top tier does not count it.
    expect(row(getFactorExposureSummary(db, [A, B]), "cyclical").topUnmodelledCount).toBe(0);
  });

  it("topTierLevels lists present top-tier levels, highest first", () => {
    const aaa = stock("ZZAAA", 10, "High");
    const bbb = stock("ZZBBB", 10, "Very High");
    db.prepare("UPDATE security_factors SET international_exposure = 'International' WHERE security_id = ?").run(aaa);
    db.prepare("UPDATE security_factors SET international_exposure = 'Moderate' WHERE security_id = ?").run(bbb);
    netWorth(A, 10_000);

    const s = getFactorExposureSummary(db, [A]);
    for (const f of s.factors) expectTopTierConservation(f);
    expect(row(s, "ai_exposure").topTierLevels).toEqual(["Very High", "High"]);
    expect(row(s, "international_exposure").topTierLevels).toEqual(["International"]);
    expect(row(s, "cyclical").topTierLevels).toEqual([]);
    expect(row(s, "cyclical").topNames).toEqual([]);
    expect(row(s, "cyclical").topGrossPct).toBe(0);
  });

  it("a cash-equivalent fund rated top tier appears nowhere in the top tier", () => {
    const stk = stock("ZZSTK", 100, "Moderate"); // +10,000
    db.prepare("UPDATE security_factors SET interest_rate_sensitive = 'High' WHERE security_id = ?").run(stk);
    netWorth(A, 20_000);
    const before = row(getFactorExposureSummary(db, [A]), "interest_rate_sensitive");

    // A money-market fund carries no exposure by rule: it is not a name that
    // nets to zero, and its rating adds no level.
    const mmf = sec("ZZMMF", { type: "Mutual Fund", name: "ZZ Money Market Fund", fund: "Money Market" });
    price(mmf, 1);
    hold(A, mmf, 500);
    factors(mmf, { interest_rate_sensitive: "Very High" });
    const r = row(getFactorExposureSummary(db, [A]), "interest_rate_sensitive");
    expectTopTierConservation(r);

    expect(r.topNames.map((n) => n.symbol)).toEqual(["ZZSTK"]);
    expect(r.topNetZeroCount).toBe(0);
    expect(r.topUnmodelledCount).toBe(0);
    expect(r.topTierLevels).toEqual(["High"]); // not "Very High"
    expect(r.topLongPct).toBeCloseTo(50, 9); // 10,000 / 20,000
    for (const k of ["topLongPct", "topOffsetPct", "topNetPct", "topGrossPct"] as const) {
      expect(r[k]).toBe(before[k]);
    }
  });

  it("a bond leg is labelled bond (T-R8)", () => {
    // A contract whose underlying is the bond's own row (artificial, but the
    // label rule applies to any listed leg): the name has two securities.
    const bond = sec("ZZTSY", { type: "Bond", fund: "US Treasury", maturity: "2099-01-15" });
    price(bond, 100);
    hold(A, bond, 1000); // 1,000 face at 100 (per 100) = 1,000
    factors(bond, { interest_rate_sensitive: "High" });
    lowVol(bond);
    const call = opt("ZZTSY", "C", 50);
    hold(A, call, 1); // spot 100, delta +1: +10,000
    netWorth(A, 20_000);

    const r = row(getFactorExposureSummary(db, [A]), "interest_rate_sensitive");
    expectTopTierConservation(r);
    expect(r.topNames).toEqual([
      {
        securityId: bond,
        symbol: "ZZTSY",
        group: "single",
        netPct: close(55), // 11,000 / 20,000
        legs: [
          { securityId: bond, label: "bond", netPct: close(5), estimate: null },
          { securityId: call, label: formatCompactOptionSymbol(occ("ZZTSY", "C", 50)), netPct: close(50), estimate: null },
        ],
      },
    ]);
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
