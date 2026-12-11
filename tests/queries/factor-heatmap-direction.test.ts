// tests/queries/factor-heatmap-direction.test.ts
//
// Diagnostics phase B, unit B3 server half (plan docs/superpowers/plans/
// 2026-12-11-diagnostics-phase-bc.md, rulings B-R5, B-R8, B-R9):
// getFactorHeatmap rows carry `direction`, the sign of the row's NET
// delta-adjusted exposure, resolved per (account, security) holding BEFORE
// the heatmap's per-symbol grouping. Weights, order and every existing field
// are unchanged, and so is computeMacroFactorTilts (pinned against figures
// worked by hand on this fixture).
//
// Invented symbols and round figures only (public repo).
import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { todayET } from "@/lib/calendar/date-utils";
import { getFactorHeatmap, type FactorHeatmapRow } from "@/lib/queries/analysis";
import { computeMacroFactorTilts } from "@/lib/compute/factors";
import { FACTOR_COLUMNS, type FactorColumn } from "@/lib/factors";

let db: Database.Database;
let A: number;
let B: number;
const TODAY = todayET();

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
const EXPIRY = addDays(TODAY, 365);
const DIR = { withDirection: true } as const;

function account(name: string): number {
  return db.prepare("INSERT INTO accounts (name) VALUES (?)").run(name).lastInsertRowid as number;
}

function sec(
  symbol: string,
  o: { type?: string; name?: string; fund?: string; underlying?: string; optionType?: "CALL" | "PUT"; strike?: number } = {}
): number {
  const isOption = o.optionType !== undefined;
  return db
    .prepare(
      `INSERT INTO securities (symbol, name, security_type, fund_category, underlying_symbol, option_type,
                               strike_price, expiration_date, currency, multiplier)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'USD', ?)`
    )
    .run(
      symbol,
      o.name ?? `${symbol} Corp`,
      o.type ?? (isOption ? "Option" : "Stock"),
      o.fund ?? null,
      o.underlying ?? null,
      o.optionType ?? null,
      o.strike ?? null,
      isOption ? EXPIRY : null,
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

/**
 * Market values: ZZAI 10,000 (Very High AI, crypto Yes); its put 2 x 10 x
 * 100 = 2,000 (inherits); ZZINV 600 (an inverse fund with no factor, High
 * AI); ZZMIX +1,000 in A and -3,000 in B = -2,000 (Moderate AI); ZZMMF 500
 * (cash fund, unrated). Total 11,100, so a weight is value / 111.
 */
function seed() {
  const ai = sec("ZZAI");
  price(ai, 100);
  hold(A, ai, 100);
  factors(ai, { ai_exposure: "Very High", crypto_adjacent: "Yes" });

  const put = sec("ZZAI P100", { underlying: "ZZAI", optionType: "PUT", strike: 100 });
  price(put, 10);
  hold(A, put, 2);

  const inv = sec("ZZINV", { type: "ETF", name: "ZZ UltraPro Short Fund" });
  price(inv, 50);
  hold(A, inv, 12);
  factors(inv, { ai_exposure: "High" });

  const mix = sec("ZZMIX");
  price(mix, 100);
  hold(A, mix, 10);
  hold(B, mix, -30);
  factors(mix, { ai_exposure: "Moderate" });

  const mmf = sec("ZZMMF", { type: "Mutual Fund", name: "ZZ Money Market Fund", fund: "Money Market" });
  price(mmf, 1);
  hold(A, mmf, 500);
}

function bySymbol(rows: FactorHeatmapRow[], symbol: string): FactorHeatmapRow {
  const r = rows.find((x) => x.symbol === symbol);
  if (!r) throw new Error(`no row ${symbol}`);
  return r;
}

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  A = account("ZZ One");
  B = account("ZZ Two");
});

describe("getFactorHeatmap direction (B-R9)", () => {
  it("a put is an offset, its stock long, an unmodelled fund null, a cash fund not an offset", () => {
    seed();
    const rows = getFactorHeatmap(db, [A, B], DIR);
    expect(bySymbol(rows, "ZZAI").direction).toBe("long");
    expect(bySymbol(rows, "ZZAI P100").direction).toBe("offset");
    expect(bySymbol(rows, "ZZINV").direction).toBeNull();
    expect(bySymbol(rows, "ZZMMF").direction).toBe("long");
  });

  it("a name long in one account and short (larger) in another sums first: offset", () => {
    seed();
    expect(bySymbol(getFactorHeatmap(db, [A, B], DIR), "ZZMIX").direction).toBe("offset");
    // Each account alone reads its own side.
    expect(bySymbol(getFactorHeatmap(db, [A], DIR), "ZZMIX").direction).toBe("long");
    expect(bySymbol(getFactorHeatmap(db, [B], DIR), "ZZMIX").direction).toBe("offset");
  });

  it("weights, order and the existing fields are unchanged (market value, not exposure)", () => {
    seed();
    const rows = getFactorHeatmap(db, [A, B], DIR);
    expect(rows.map((r) => r.symbol)).toEqual(["ZZAI", "ZZAI P100", "ZZINV", "ZZMMF", "ZZMIX"]);
    const weight = (s: string) => bySymbol(rows, s).weight_pct;
    expect(weight("ZZAI")).toBeCloseTo(10_000 / 111, 9);
    expect(weight("ZZAI P100")).toBeCloseTo(2_000 / 111, 9);
    expect(weight("ZZINV")).toBeCloseTo(600 / 111, 9);
    expect(weight("ZZMIX")).toBeCloseTo(-2_000 / 111, 9);
    expect(weight("ZZMMF")).toBeCloseTo(500 / 111, 9);
    expect(bySymbol(rows, "ZZMIX").market_value).toBeCloseTo(-2_000, 9);
    expect(bySymbol(rows, "ZZAI P100").ai_exposure).toBe("Very High");
    expect(bySymbol(rows, "ZZAI P100").is_option).toBe(true);
  });

  it("[] reads no account", () => {
    seed();
    expect(getFactorHeatmap(db, [], DIR)).toEqual([]);
  });

  it("undefined reads every account", () => {
    seed();
    expect(getFactorHeatmap(db, undefined, DIR)).toEqual(getFactorHeatmap(db, [A, B], DIR));
  });
});

describe("direction is opt-in", () => {
  it("without the option no row carries a direction and every other field is identical", () => {
    seed();
    const plain = getFactorHeatmap(db, [A, B]);
    expect(plain.every((r) => !("direction" in r))).toBe(true);
    const withDir = getFactorHeatmap(db, [A, B], DIR).map(({ direction: _direction, ...rest }) => rest);
    expect(withDir).toEqual(plain);
  });
});

describe("computeMacroFactorTilts is unchanged (B-R5)", () => {
  it("matches figures worked by hand: market-value weights times the level multiplier", () => {
    seed();
    const tilts = computeMacroFactorTilts(db, { accountIds: [A, B] });
    expect(tilts.map((t) => t.factor)).toEqual([...FACTOR_COLUMNS]);

    const expected: Record<string, { exposurePct: number; top: Array<[string, number]> }> = {
      // Very High 1.0 x (10,000 + 2,000) + High 0.75 x 600 + Moderate 0.5 x -2,000, over 111.
      ai_exposure: {
        exposurePct: 11_450 / 111,
        top: [
          ["ZZAI", 10_000 / 111],
          ["ZZAI P100", 2_000 / 111],
          ["ZZINV", (0.75 * 600) / 111],
          ["ZZMIX", (0.5 * -2_000) / 111],
        ],
      },
      // Yes is 1.0 on ZZAI and its put.
      crypto_adjacent: {
        exposurePct: 12_000 / 111,
        top: [
          ["ZZAI", 10_000 / 111],
          ["ZZAI P100", 2_000 / 111],
        ],
      },
    };
    for (const t of tilts) {
      const e = expected[t.factor] ?? { exposurePct: 0, top: [] };
      expect(t.exposurePct, t.factor).toBeCloseTo(e.exposurePct, 9);
      expect(t.topContributors.map((c) => c.symbol), t.factor).toEqual(e.top.map(([s]) => s));
      t.topContributors.forEach((c, i) => expect(c.weight).toBeCloseTo(e.top[i][1], 9));
    }
  });
});
