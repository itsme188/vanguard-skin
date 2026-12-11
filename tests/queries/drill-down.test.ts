import { describe, it, expect, beforeEach } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "@/lib/db/migrate";
import { getHoldingsInBucket } from "@/lib/queries/drill-down";
import {
  analysisOwnSector,
  getAllocationByDimension,
  SECTOR_OWN_BUCKET_SQL,
} from "@/lib/queries/analysis";
import { explodeHoldingBySector } from "@/lib/compute/explode-sector";

// Migration 002 seeds: 1=Vanguard Taxable, 2=Vanguard Roth IRA, 3=IBKR.

function seedBasicPortfolio(db: Database.Database) {
  // Securities — span 2 sectors + 2 factor levels + a non-factor row.
  db.prepare(
    `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (1, 'AAPL', 'Apple Inc.', 'Stock', 'Technology')`
  ).run();
  db.prepare(
    `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (2, 'MSFT', 'Microsoft Corp.', 'Stock', 'Technology')`
  ).run();
  db.prepare(
    `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (3, 'JNJ', 'Johnson & Johnson', 'Stock', 'Healthcare')`
  ).run();
  db.prepare(
    `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (4, 'XOM', 'Exxon Mobil', 'Stock', 'Energy')`
  ).run();

  // Factor classifications — AAPL/MSFT High AI, JNJ no AI, XOM Low AI.
  db.prepare(
    `INSERT INTO security_factors (security_id, growth_vs_value, ai_exposure) VALUES (1, 'Growth', 'High')`
  ).run();
  db.prepare(
    `INSERT INTO security_factors (security_id, growth_vs_value, ai_exposure) VALUES (2, 'Growth', 'High')`
  ).run();
  db.prepare(
    `INSERT INTO security_factors (security_id, growth_vs_value, ai_exposure) VALUES (3, 'Value', 'No')`
  ).run();
  db.prepare(
    `INSERT INTO security_factors (security_id, growth_vs_value, ai_exposure) VALUES (4, 'Value', 'Low')`
  ).run();

  // Cached betas — at the writer's lookback (BETA_LOOKBACK_DAYS = 60)
  db.prepare(
    `INSERT INTO security_betas (security_id, lookback_days, beta, computed_at) VALUES (1, 60, 1.2, '2026-05-10')`
  ).run();
  db.prepare(
    `INSERT INTO security_betas (security_id, lookback_days, beta, computed_at) VALUES (2, 60, 1.1, '2026-05-10')`
  ).run();
  db.prepare(
    `INSERT INTO security_betas (security_id, lookback_days, beta, computed_at) VALUES (3, 60, 0.6, '2026-05-10')`
  ).run();
  // XOM intentionally has no cached beta — verifies the LEFT JOIN returns null.

  // Latest prices (one per security)
  const today = new Date().toISOString().slice(0, 10);
  db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (1, ?, 200, 'tws')`).run(today);
  db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (2, ?, 400, 'tws')`).run(today);
  db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (3, ?, 150, 'tws')`).run(today);
  db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (4, ?, 100, 'tws')`).run(today);

  // Holdings:
  //   acct 1 (Vanguard Taxable): AAPL 10 shares ($2000), JNJ 20 shares ($3000)
  //   acct 2 (Vanguard Roth):    XOM  50 shares ($5000)
  //   acct 3 (IBKR):             MSFT  5 shares ($2000)
  db.prepare(
    `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, 1, '2026-04-30', 10, 'vg-aapl')`
  ).run();
  db.prepare(
    `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, 3, '2026-04-30', 20, 'vg-jnj')`
  ).run();
  db.prepare(
    `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (2, 4, '2026-04-30', 50, 'vg-xom')`
  ).run();
  db.prepare(
    `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (3, 2, ?, 5, 'tws-msft')`
  ).run(today);
}

describe("getHoldingsInBucket", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    seedBasicPortfolio(db);
  });

  it("classification + sector='Technology' returns only Tech-sector securities", () => {
    const rows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "Technology",
    });
    const symbols = rows.map((r) => r.symbol).sort();
    expect(symbols).toEqual(["AAPL", "MSFT"]);
    // Sorted by market_value DESC: MSFT ($2000), AAPL ($2000) — either order fine,
    // but both should land in the result.
    expect(rows.every((r) => r.sector === "Technology")).toBe(true);
    // Weight is fraction of SCOPE total ($12k), so AAPL 2000/12000 ≈ 0.1667.
    const aapl = rows.find((r) => r.symbol === "AAPL")!;
    expect(aapl.weight).toBeCloseTo(2000 / 12000, 4);
    // Beta from security_betas cache.
    expect(aapl.beta).toBe(1.2);
    // Factors include the populated columns.
    expect(aapl.factors.ai_exposure).toBe("High");
    expect(aapl.factors.growth_vs_value).toBe("Growth");
  });

  it("factor + factor=ai_exposure + bucket='High' returns only AI=High securities", () => {
    const rows = getHoldingsInBucket(db, "all", {
      kind: "factor",
      factor: "ai_exposure",
      bucket: "High",
    });
    const symbols = rows.map((r) => r.symbol).sort();
    expect(symbols).toEqual(["AAPL", "MSFT"]);
    // JNJ (No) and XOM (Low) excluded.
  });

  it("sector kind (alias for classification.sector)", () => {
    const rows = getHoldingsInBucket(db, "all", {
      kind: "sector",
      sector: "Healthcare",
    });
    expect(rows.map((r) => r.symbol)).toEqual(["JNJ"]);
    expect(rows[0].sector).toBe("Healthcare");
    // JNJ is $3000 of $12k scope total.
    expect(rows[0].weight).toBeCloseTo(3000 / 12000, 4);
  });

  it("risk kind with topN=5 returns at most 5 rows, ranked by risk contribution", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "risk", topN: 5 });
    expect(rows.length).toBeLessThanOrEqual(5);
    expect(rows.length).toBe(4); // only 4 holdings in seed

    // This seed carries ONE close per security, so computePositionRisk cannot
    // publish a volatility for anything and every risk contribution is null.
    // The list then falls back to the universe's own order — market value
    // desc — which is the honest answer when there is no return history:
    //   XOM $5,000 · JNJ $3,000 · AAPL $2,000 · MSFT $2,000
    expect(rows.every((r) => r.riskContribution === null)).toBe(true);
    expect(rows[0].symbol).toBe("XOM");
    expect(rows[1].symbol).toBe("JNJ");
    expect(rows.slice(2).map((r) => r.symbol).sort()).toEqual(["AAPL", "MSFT"]);
    // XOM has no cached beta — null surfaces.
    expect(rows[0].beta).toBeNull();
    // The cached beta must no longer decide order or membership: the old
    // `market_value * COALESCE(beta, 1)` proxy ranked AAPL (beta 1.2) above
    // JNJ, a position 50% larger.
    // [qa:analysis-risk-drawer--top10-by-risk-ranked-by-value-vmfxx-first]
    expect(rows.map((r) => r.symbol)).not.toEqual(["XOM", "AAPL", "MSFT", "JNJ"]);
  });

  it("accountIds filter limits results to that account", () => {
    // IBKR scope (account 3) holds only MSFT.
    const rows = getHoldingsInBucket(
      db,
      "ibkr",
      { kind: "classification", dimension: "sector", bucket: "Technology" },
      [3]
    );
    expect(rows.map((r) => r.symbol)).toEqual(["MSFT"]);
    // MSFT weight relative to IBKR-scope total ($2000) is 1.0.
    expect(rows[0].weight).toBeCloseTo(1.0, 4);
  });

  it("unknown bucket returns empty array (no crash)", () => {
    const rows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "NonexistentSector",
    });
    expect(rows).toEqual([]);
  });
});

// Regression: the beta join must use the same lookback the refresh script
// writes (60 days) — with only 60-day rows in the table (production shape)
// a 252-day join renders every Beta cell null.
// [qa:analysis-whatif--portfolio-beta-always-one-lookback-mismatch]
describe("beta lookback matches the production beta writer", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    seedBasicPortfolio(db);
    db.prepare(`DELETE FROM security_betas`).run();
    db.prepare(`INSERT INTO security_betas (security_id, lookback_days, beta, computed_at) VALUES (1, 60, 1.2, '2026-08-01')`).run();
  });

  it("risk drawer rows surface betas cached at the writer's lookback", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "risk", topN: 5 });
    const aapl = rows.find((r) => r.symbol === "AAPL");
    expect(aapl).toBeDefined();
    expect(aapl!.beta).toBe(1.2);
  });
});

// Regression: a security held in multiple accounts must appear ONCE, with
// its market_value SUMMED across accounts — not once PER (account, security)
// row. Un-aggregated rows double the "TOP 10 BY RISK" list's occupancy for
// any multi-account name, pushing a genuinely large single-account position
// out of the top N entirely.
// [qa:analysis-risk-drawer--top10-duplicates-per-account-rows-omits-top-risk-contributor]
describe("multi-account security aggregation", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);

    // DUPX is held in TWO accounts (1 and 3), $1,500 each -> should collapse
    // to ONE row with market_value = $3,000 once aggregated.
    db.prepare(
      `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (1, 'DUPX', 'Duplicate Corp', 'Stock', 'Discretionary')`
    ).run();
    db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (1, '2026-08-30', 100, 'tws')`).run();
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, 1, '2026-08-30', 15, 'dupx-acct1')`
    ).run();
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (3, 1, '2026-08-30', 15, 'dupx-acct3')`
    ).run();

    // 8 single-account securities, all worth clearly more than DUPX's
    // aggregate ($3,000), so they always occupy ranks 1-8.
    const highs = [95, 90, 85, 80, 75, 70, 65, 60]; // quantities @ $100 -> $9500..$6000
    highs.forEach((qty, i) => {
      const id = 10 + i;
      const symbol = `HIGH${i + 1}`;
      db.prepare(
        `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (?, ?, ?, 'Stock', 'Discretionary')`
      ).run(id, symbol, `${symbol} Inc.`);
      db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (?, '2026-08-30', 100, 'tws')`).run(id);
      db.prepare(
        `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, ?, '2026-08-30', ?, ?)`
      ).run(id, qty, `${symbol.toLowerCase()}-acct1`);
    });

    // OMITTED: single-account, $1,400 -- ranks 11th under the un-aggregated
    // (12-row) ordering because DUPX's two $1,500 rows occupy ranks 9-10,
    // but ranks 10th (last slot) once DUPX collapses to one $3,000 row.
    db.prepare(
      `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (99, 'OMITTED', 'Omitted Corp', 'Stock', 'Discretionary')`
    ).run();
    db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (99, '2026-08-30', 100, 'tws')`).run();
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (2, 99, '2026-08-30', 14, 'omitted-acct2')`
    ).run();
  });

  it("a security held in two accounts appears ONCE with market_value summed across accounts", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "risk", topN: 100 });
    const dupxRows = rows.filter((r) => r.symbol === "DUPX");
    expect(dupxRows).toHaveLength(1);
    expect(dupxRows[0].marketValue).toBeCloseTo(3000, 5);
    const total = rows.reduce((sum, r) => sum + r.marketValue, 0);
    expect(dupxRows[0].weight).toBeCloseTo(3000 / total, 5);
  });

  it("kind:risk topN:10 returns 10 DISTINCT securityIds (no per-account duplicates)", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "risk", topN: 10 });
    expect(rows).toHaveLength(10);
    const distinctIds = new Set(rows.map((r) => r.securityId));
    expect(distinctIds.size).toBe(10);
  });

  it("collapsing DUPX's duplicate rows frees a slot for the rank-11 contributor", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "risk", topN: 10 });
    expect(rows.some((r) => r.symbol === "OMITTED")).toBe(true);
  });
});

// Regression: the panel must list every holding the breakdown row counted.
// The CTE's `close_price > 0` filter and the outer `market_value > 0` filter
// silently dropped unpriced holdings (no price row at all) and short legs
// (negative market_value) even though `getAllocationByDimension`'s
// position_count includes them — so the drill-down panel showed FEWER
// holdings than the row's own count said it should.
// [qa:analysis-sector-drilldown--holdings-count-disagrees-with-row-and-drops-shorts-regression-1]
describe("panel lists every holding the breakdown row counted", () => {
  let db: Database.Database;
  const SECTOR = "DrillSectorX";

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);

    db.prepare(
      `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (1, 'LONGX', 'Long Corp', 'Stock', ?)`
    ).run(SECTOR);
    db.prepare(
      `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (2, 'NOPRICEX', 'No Price Corp', 'Stock', ?)`
    ).run(SECTOR);
    db.prepare(
      `INSERT INTO securities (id, symbol, name, security_type, sector) VALUES (3, 'SHORTX', 'Short Corp', 'Stock', ?)`
    ).run(SECTOR);

    db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (1, '2026-08-30', 50, 'tws')`).run();
    // NOPRICEX intentionally has NO price row anywhere.
    db.prepare(`INSERT INTO prices (security_id, date, close_price, source) VALUES (3, '2026-08-30', 20, 'tws')`).run();

    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, 1, '2026-08-30', 10, 'longx-acct1')`
    ).run();
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, 2, '2026-08-30', 5, 'nopricex-acct1')`
    ).run();
    // Short leg: negative quantity, priced.
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key) VALUES (1, 3, '2026-08-30', -8, 'shortx-acct1')`
    ).run();
  });

  it("returns the priced long, the unpriced holding (marketValue 0), and the short leg (negative marketValue)", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "sector", sector: SECTOR });
    const symbols = rows.map((r) => r.symbol).sort();
    expect(symbols).toEqual(["LONGX", "NOPRICEX", "SHORTX"]);

    const longRow = rows.find((r) => r.symbol === "LONGX")!;
    const noPriceRow = rows.find((r) => r.symbol === "NOPRICEX")!;
    const shortRow = rows.find((r) => r.symbol === "SHORTX")!;

    expect(longRow.marketValue).toBeCloseTo(500, 5);
    expect(noPriceRow.marketValue).toBe(0);
    expect(shortRow.marketValue).toBeCloseTo(-160, 5);
    expect(shortRow.weight).toBeLessThan(0);
  });

  it("row count equals lib/queries/analysis.ts's position_count for the same sector bucket", () => {
    const rows = getHoldingsInBucket(db, "all", { kind: "sector", sector: SECTOR });
    const breakdown = getAllocationByDimension(db, "sector");
    const bucket = breakdown.find((b) => b.group_name === SECTOR);
    expect(bucket).toBeDefined();
    expect(bucket!.position_count).toBe(3);
    expect(rows.length).toBe(bucket!.position_count);
  });
});

// [qa:analysis-sector-drilldown--us-treasury-row-8-positions-opens-empty-panel]
//
// Root cause: the sector breakdown (getSectorAllocationWithLookThrough) buckets
// a holding with no ETF look-through weights via `r.sector ?? r.fund_category`
// (lib/compute/explode-sector.ts's explodeHoldingBySector), so a bond whose
// `sector` is NULL and `fund_category` is 'US Treasury' lands in a bucket
// literally named "US Treasury". getHoldingsInBucket filtered sector
// drill-downs with a plain `s.sector = ?`, which a NULL sector can never
// match — the panel opened on 0 holdings for a row the breakdown said held
// several positions.
//
// The UI's classification-mode breakdown row click (AnalysisView.tsx's
// handleClassificationDrill) constructs
// `{ kind: "classification", dimension: "sector", bucket }` — that is the
// path under test here (the Sector tilt's bar click uses it too since
// ruling R4, 2026-12-11).
//
// Ruling R4 (Analysis Diagnostics phase A, 2026-12-11): a bond's fund_category
// is no longer its sector bucket. A sectorless bond is "Fixed Income" (the
// "US Treasury" row is gone) and a cash-equivalent fund is
// "Cash-equivalent funds". The drill-down follows the breakdown either way.
describe("getHoldingsInBucket sector fallback matches the breakdown's fund_category fallback", () => {
  let db: Database.Database;

  function seedSecurity(
    id: number,
    symbol: string,
    opts: { sector?: string | null; fund_category?: string | null; security_type?: string } = {}
  ) {
    db.prepare(
      `INSERT INTO securities (id, symbol, name, security_type, sector, fund_category)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      symbol,
      `${symbol} Inc`,
      opts.security_type ?? "Stock",
      opts.sector ?? null,
      opts.fund_category ?? null
    );
  }

  function seedHoldingAndPrice(securityId: number, quantity: number, price: number) {
    db.prepare(
      `INSERT INTO holdings (account_id, security_id, as_of_date, quantity, source_key)
       VALUES (1, ?, '2026-09-01', ?, ?)`
    ).run(securityId, quantity, `test:${securityId}`);
    db.prepare(
      `INSERT INTO prices (security_id, date, close_price, source) VALUES (?, '2026-09-01', ?, 'test')`
    ).run(securityId, price);
  }

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
  });

  it("a bond with NULL sector and fund_category 'US Treasury' drills under 'Fixed Income' via the classification path the UI uses", () => {
    const treasuryId = 101;
    seedSecurity(treasuryId, "TSY-A", {
      sector: null,
      fund_category: "US Treasury",
      security_type: "Bond",
    });
    seedHoldingAndPrice(treasuryId, 100, 98);

    const rows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "Fixed Income",
    });
    expect(rows.map((r) => r.symbol)).toEqual(["TSY-A"]);

    // The breakdown must actually count this row there too — otherwise this
    // test would only prove the two sides are consistently wrong.
    const breakdown = getAllocationByDimension(db, "sector");
    const bucket = breakdown.find((b) => b.group_name === "Fixed Income");
    expect(bucket).toBeDefined();
    expect(bucket!.position_count).toBe(1);
    expect(breakdown.find((b) => b.group_name === "US Treasury")).toBeUndefined();
  });

  it("a stock with sector 'Technology' still drills under 'Technology' and NOT under 'US Treasury'", () => {
    const techId = 102;
    seedSecurity(techId, "TCH-A", { sector: "Technology", fund_category: null, security_type: "Stock" });
    seedHoldingAndPrice(techId, 10, 500);

    const techRows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "Technology",
    });
    expect(techRows.map((r) => r.symbol)).toEqual(["TCH-A"]);

    const treasuryRows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "US Treasury",
    });
    expect(treasuryRows).toEqual([]);
  });

  it("a security with sector 'Utilities' AND a non-null fund_category matches on sector, not on fund_category", () => {
    const utilId = 103;
    seedSecurity(utilId, "UTL-A", {
      sector: "Utilities",
      fund_category: "Some Other Category",
      security_type: "Stock",
    });
    seedHoldingAndPrice(utilId, 20, 60);

    const utilRows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "Utilities",
    });
    expect(utilRows.map((r) => r.symbol)).toEqual(["UTL-A"]);

    const categoryRows = getHoldingsInBucket(db, "all", {
      kind: "classification",
      dimension: "sector",
      bucket: "Some Other Category",
    });
    expect(categoryRows).toEqual([]);
  });

  // Pins the SQL twin (SECTOR_OWN_BUCKET_SQL, lib/queries/analysis.ts) to its
  // JS original (explodeHoldingBySector's non-look-through branch,
  // lib/compute/explode-sector.ts) so the two formulas cannot silently drift
  // apart again. Exercised against a matrix including the edge cases the JS
  // side treats specially: an empty-string sector does NOT fall through to
  // fund_category (nullish coalesce only triggers on null/undefined), a
  // whitespace-only sector is treated as blank, and the literal string "null"
  // is NOT guarded against on either side.
  it("SECTOR_OWN_BUCKET_SQL agrees with explodeHoldingBySector's own-sector fallback for every case", () => {
    const cases: Array<{
      sector: string | null;
      fund_category: string | null;
      security_type: string;
    }> = [
      { sector: null, fund_category: "US Treasury", security_type: "Bond" },
      { sector: "Technology", fund_category: null, security_type: "Stock" },
      { sector: "Utilities", fund_category: "Some Other Category", security_type: "Stock" },
      { sector: null, fund_category: null, security_type: "Bond" },
      { sector: null, fund_category: null, security_type: "Stock" },
      { sector: "", fund_category: "US Treasury", security_type: "Bond" },
      { sector: "   ", fund_category: "US Treasury", security_type: "Bond" },
      { sector: "null", fund_category: null, security_type: "Stock" },
      // Ruling R4: a bond keeps a stored sector; a cash-equivalent fund is
      // "Cash-equivalent funds" whatever it stores.
      { sector: "Utilities", fund_category: "US Treasury", security_type: "Bond" },
      { sector: "Fixed Income", fund_category: "Cash Equivalent", security_type: "Mutual Fund" },
      { sector: null, fund_category: "Money Market", security_type: "ETF" },
      { sector: null, fund_category: null, security_type: "money_market" },
    ];

    let nextId = 900;
    for (const c of cases) {
      const id = nextId++;
      const symbol = `PIN-${id}`;
      seedSecurity(id, symbol, c);

      const sqlRow = db
        .prepare(`SELECT ${SECTOR_OWN_BUCKET_SQL} AS bucket FROM securities s WHERE s.id = ?`)
        .get(id) as { bucket: string };

      // explodeHoldingBySector's look-through branch never engages for a
      // Stock/Bond security_type (no weights map entry exists), so this call
      // exercises exactly the own-sector fallback the SQL above mirrors. The
      // caller-side decision is analysisOwnSector (ruling R4), the one the
      // Breakdown, its drill-down and the Sector tilt feed the helper.
      const jsParts = explodeHoldingBySector(
        symbol,
        c.security_type,
        100,
        new Map(),
        analysisOwnSector(c)
      );
      expect(jsParts).toHaveLength(1);
      expect(sqlRow.bucket).toBe(jsParts[0].sector);
    }
  });
});
