/**
 * Analysis queries for factor analysis, allocation breakdown, and concentration metrics.
 * Supports classification columns (migration 008) and thematic factors (migration 010).
 */

import type Database from "better-sqlite3";
import { unmaturedSecuritySql } from "@/lib/db/eastern-day-sql";
import {
  FACTOR_COLUMNS,
  FACTOR_SORT_RANK,
  NOT_APPLICABLE_LEVEL,
  STRIP_FACTORS,
  factorNotApplicableToFixedIncome,
  isFactorTopTier,
  type FactorColumn,
} from "@/lib/factors";
import type {
  FactorExposureSummary,
  FactorExposureSummaryRow,
  FactorLegEstimate,
  FactorNameGroup,
  FactorTopTierLeg,
  FactorTopTierName,
} from "@/lib/analysis/factor-summary-types";
import { formatCompactOptionSymbol } from "@/lib/format";
import { latestHoldingsPredicate } from "@/lib/queries/latest-holdings";
import { accountScopeAndSql, accountScopeCondition } from "@/lib/queries/account-scope-sql";
import {
  getConcentrationUniverse,
  splitConcentrationUniverse,
} from "@/lib/queries/concentration-universe";
import { explodeHoldingBySector } from "@/lib/compute/explode-sector";
import { getEtfSectorWeights } from "@/lib/queries/etf-weights";
import {
  getOptionExposureMap,
  resolveBookRowExposure,
  totalBookExposure,
  exposureNetWorth,
  exposureShareBase,
  exposureShare,
  exposureNameKey,
  nameNettedExposure,
  leverageIdentityColumnsSql,
  leverageUnderlyingJoinSql,
  type BookExposureRow,
  HOLDING_VALUE_USD_SQL,
} from "@/lib/compute/exposure";
import { liveOptionExpirationSql } from "@/lib/compute/option-expiry";
import { marketCapCategoryBucketSql } from "@/lib/securities/normalize-market-cap";
import { normalizeSector } from "@/lib/securities/normalize-sector";
import {
  cashEquivalentSecuritySql,
  isCashEquivalentSecurity,
} from "@/lib/compute/cash-equivalents";
import { fixedIncomeOrCashHoldingSql } from "@/lib/compute/fixed-income-or-cash";

// ─── Types ───────────────────────────────────────────────────────

export type AllocationDimension =
  | "fund_category"
  | "geography"
  | "market_cap_category"
  | "style"
  | "sector"
  | "asset_class"
  | "security_type"
  | "credit_rating"
  | "account"
  | "symbol"
  | FactorColumn;

export interface AllocationEntry {
  group_name: string;
  total_market_value: number;
  /**
   * total_market_value as % of the scope's signed holdings total (longs minus
   * shorts, no broker cash): the total the Fixed Income card's Bond
   * Allocation also divides by (E3). Null when that total is zero or
   * negative: a share of it would flip every sign.
   */
  percentage: number | null;
  /** Signed delta-adjusted exposure: stocks at MV (a leveraged or inverse
   *  fund times its signed factor; a cash-equivalent fund 0), options at
   *  Δ-notional (puts negative). See lib/compute/exposure.ts
   *  (resolveBookRowExposure). */
  net_exposure: number;
  /** net_exposure as % of the scope's NET WORTH, the Diagnostics badge's
   *  base (exposureShareBase); null when that base is missing, not
   *  positive, or tiny against gross exposure. Its sign is the bucket's
   *  exposure sign. */
  exposure_pct: number | null;
  /** Leveraged or inverse funds (or options on them) in this bucket with no
   *  usable factor: left out of net_exposure, their value kept in
   *  total_market_value. Distinct securities. */
  leveraged_unmodelled_count?: number;
  position_count: number;
  /** Sum of the bucket's positive values, each security netted across the
   *  scoped accounts first (owner ruling 2026-11-24; an option stays in its
   *  own bucket). The long-only donut draws this; `total_market_value` stays
   *  the net the table shows. */
  long_value?: number;
  /** Sum of the bucket's negative values, netted the same way (zero or negative). */
  short_value?: number;
}

export interface ConcentrationMetrics {
  /**
   * Herfindahl over GROSS weights (decision 2026-09-22): each position's
   * |market value| over the book's Σ |market value|, so the index stays in
   * (0, 1] even when the book carries shorts.
   */
  hhi: number;
  effective_positions: number;
  /**
   * The same index over INVESTED holdings only (owner ruling 28 = B,
   * 2026-11-16): weights over the risky positions' own Σ |market value|,
   * cash and cash equivalents left out. `hhi` counts cash as dilution, so
   * 1/hhi is not a count of names; 1/invested_hhi is. Equal to `hhi` when the
   * scope holds no cash; 0 when there is no risky position (as `hhi`).
   */
  invested_hhi: number;
  top_positions: Array<{
    symbol: string;
    security_name: string | null;
    /** SIGNED — a short is worth negative dollars and renders that way. */
    market_value: number;
    /** GROSS share of the book, always >= 0 (decision 2026-09-22). */
    weight_pct: number;
  }>;
  /**
   * "Cash and equivalents" (owner ruling 2026-11-15): every cash-equivalent
   * holding in scope as ONE line. It is part of the whole-book denominator
   * (it dilutes every weight above) but it is never in `top_positions`,
   * never in the HHI's sum of squares and never a warning.
   */
  cash: {
    /** Signed USD value of the bucket. */
    market_value: number;
    /** Share of the whole book (gross), 0-100. */
    weight_pct: number;
    /** How many cash-equivalent securities make it up. */
    holding_count: number;
  };
  /**
   * Cash-equivalent holdings valued BELOW zero (a debit balance, i.e.
   * borrowing). Never in `cash` and never dilution (review 2026-11-15, R4);
   * the card says so in one plain line when `holding_count > 0`.
   */
  negative_cash: {
    /** Summed (negative) USD value. */
    market_value: number;
    holding_count: number;
  };
  warnings: string[];
}

export interface ClassificationCoverage {
  total: number;
  classified: number;
  unclassified: number;
  coverage_pct: number;
  by_source: Array<{ source: string; count: number }>;
  unclassified_securities: Array<{
    id: number;
    symbol: string;
    name: string | null;
    security_type: string | null;
  }>;
}

export interface AnalysisDataCoverage {
  holdingsTotal: number;
  snapshotTotal: number;
  coveragePct: number;
  missingAccounts: string[];
  holdingsDate: string | null;
  /**
   * True when at least one account in scope is measured OUTSIDE cash: its
   * latest snapshot states a cash balance, so that balance is taken off the
   * snapshot side and cash-equivalent holdings (money-market / sweep funds)
   * are left off the holdings side. Both totals above are then "invested
   * value", not whole-account value.
   */
  cashExcluded: boolean;
  /**
   * `accounts.name` of every account in scope whose latest snapshot does NOT
   * state a cash balance (statement snapshots store NULL). Those accounts are
   * measured on whole value, so a gap there may be cash rather than missing
   * holdings — the banner must say so and never guess.
   */
  unknownCashAccounts: string[];
}

// ─── Latest holdings CTE (reused across queries) ────────────────
// Per-(account, security) incl. shorts — the SAME universe the exposure /
// Greeks surfaces use (user decision 2026-07-28, overruling the earlier
// keyBy:"account" staleness-washing choice). keyBy:"account" dropped any
// security whose newest row predates the account's newest row (live: 4 open
// option positions vanished from allocation while listed two cards below)
// and includeShorts:false dropped real short exposure, producing a false
// "N of N (100%)" coverage badge. Closed positions are excluded by the
// reconcilers' quantity-0 tombstone rows (quantity != 0 in the predicate),
// so per-(account, security) no longer needs the account-date wash.

// A function, not a constant: latestHoldingsPredicate reads the Eastern today
// (matured bonds, 2026-12-08), so the CTE is built per query, never frozen at
// module load.
const latestHoldingsCte = (): string => `
  latest_holdings AS (
    SELECT h.*
    FROM holdings h
    WHERE ${latestHoldingsPredicate({ keyBy: "account_security", includeShorts: true })}
  ),
  latest_prices AS (
    SELECT p.security_id, p.close_price
    FROM prices p
    INNER JOIN (SELECT security_id, MAX(date) AS max_date FROM prices GROUP BY security_id) lp
    ON p.security_id = lp.security_id AND p.date = lp.max_date
  )
`;

/**
 * One holdings row's value in USD — the ONE expression the allocation
 * breakdown, the data-coverage figure and the drill-down panel
 * (lib/queries/drill-down.ts) all read, so a row and the panel it opens can
 * never value a holding two ways. Defined beside the exposure readers
 * (lib/compute/exposure.ts), which select the same rule; re-exported here
 * for the readers that import it from this module. Priced: adjusted market
 * value. Unpriced with a NONZERO cost basis (a short's is negative): the
 * cost basis. Otherwise 0.
 */
export { HOLDING_VALUE_USD_SQL };

/**
 * A bond past its maturity date is no longer a position. Shared with the
 * drill-down so a matured bond leaves the row and its panel together.
 * Needs alias `s` (securities) in scope.
 */
export function UNMATURED_SECURITY_SQL(): string {
  // Eastern day, resolved per call: never SQLite's UTC date('now').
  return unmaturedSecuritySql("s");
}

/**
 * Split one holding across sectors (explodeHoldingBySector) and MERGE the
 * parts by normalised sector. A fund whose weight rows carry two vendor names
 * for one sector ("Information Technology" and "Technology") is one part of
 * that sector, not two — the row counts it once and the panel lists it once.
 * A stored raw vendor alias on a plain holding lands in the normalised bucket
 * the same way (project rule: never bucket a raw vendor string).
 */
export function explodeHoldingByNormalizedSector(
  symbol: string,
  securityType: string | null,
  marketValue: number,
  weights: Parameters<typeof explodeHoldingBySector>[3],
  ownSector?: string | null
): Array<{ sector: string; value: number }> {
  const merged = new Map<string, number>();
  for (const part of explodeHoldingBySector(symbol, securityType, marketValue, weights, ownSector)) {
    const sector = normalizeSector(part.sector) ?? part.sector;
    merged.set(sector, (merged.get(sector) ?? 0) + part.value);
  }
  return [...merged.entries()].map(([sector, value]) => ({ sector, value }));
}

/**
 * The Sector bucket of a cash-equivalent fund on the Analysis surfaces
 * (ruling R4, 2026-12-11): the concentration card's own words
 * (CASH_FUNDS_LABEL in ClassificationCard.tsx, a client file this server
 * module cannot import; a test pins the two equal).
 */
export const ANALYSIS_CASH_FUNDS_SECTOR = "Cash-equivalent funds";

/** A sectorless bond's bucket (explodeHoldingBySector's own fallback word). */
const FIXED_INCOME_SECTOR = "Fixed Income";

/**
 * The own sector the Analysis surfaces feed the sector split (ruling R4,
 * Analysis Diagnostics phase A). ONE decision, read by the Sector Breakdown
 * (both branches of getSectorAllocationWithLookThrough), the sector
 * drill-down (lib/queries/drill-down.ts) and the Sector tilt
 * (lib/compute/factors.ts buildSectorTilt); SQL twin SECTOR_OWN_BUCKET_SQL.
 *   - a cash-equivalent fund: "Cash-equivalent funds" (never merged into the
 *     bond row; `explodeHoldingForAnalysisSector` also bypasses its cached
 *     look-through weights);
 *   - a Bond: its stored sector when non-blank, else "Fixed Income". The
 *     fund_category fallback is not read for a bond (the static classifier
 *     stamps every bond "US Treasury", which made a second bond row);
 *   - anything else: `sector ?? fund_category`, unchanged.
 * Cash deploy, scenarios, hedging and exposure-delta do NOT read this: they
 * call explodeHoldingBySector with their own identity rules.
 */
export function analysisOwnSector(sec: {
  sector: string | null;
  fund_category: string | null;
  security_type: string | null;
}): string | null {
  if (isCashEquivalentSecurity(sec)) return ANALYSIS_CASH_FUNDS_SECTOR;
  if ((sec.security_type ?? "").toLowerCase() === "bond") {
    return sec.sector && sec.sector.trim() !== "" ? sec.sector : FIXED_INCOME_SECTOR;
  }
  return sec.sector ?? sec.fund_category;
}

/**
 * The Analysis sector split of one holding: a cash-equivalent fund is ONE
 * "Cash-equivalent funds" part (its cached fund weights, if any, are never
 * read: explodeHoldingBySector reads weights before the own sector, so the
 * label alone would not be enough); anything else goes through
 * explodeHoldingByNormalizedSector with `analysisOwnSector`.
 */
export function explodeHoldingForAnalysisSector(
  sec: {
    symbol: string;
    security_type: string | null;
    fund_category: string | null;
    sector: string | null;
  },
  value: number,
  weights: Parameters<typeof explodeHoldingBySector>[3]
): Array<{ sector: string; value: number }> {
  if (isCashEquivalentSecurity(sec)) return [{ sector: ANALYSIS_CASH_FUNDS_SECTOR, value }];
  return explodeHoldingByNormalizedSector(
    sec.symbol,
    sec.security_type,
    value,
    weights,
    analysisOwnSector(sec)
  );
}

// ─── Query functions ─────────────────────────────────────────────

/**
 * Get portfolio allocation breakdown by any dimension.
 * Supports new classification columns (fund_category, geography, etc.)
 * plus existing dimensions (sector, asset_class, account, symbol).
 */
/** Check if a dimension is a factor column (needs security_factors JOIN) */
function isFactorDimension(dim: AllocationDimension): dim is FactorColumn {
  return (FACTOR_COLUMNS as readonly string[]).includes(dim);
}

// Single source for the breakdown's per-dimension bucket SQL expression.
// getHoldingsInBucket (lib/queries/drill-down.ts) filters classification
// drill-downs through this SAME expression so a bucket label the breakdown
// produced (e.g. the 'Unclassified' / 'Unknown' NULL-coalesce buckets, or the
// literal-string-"null" guard) always matches back to the rows that made it
// up — a plain `s.<dimension> = ?` filter can never match a NULL or
// literal-'null' row, which opened the drill-down panel empty
// [qa:analysis-drilldown--unclassified-category-row-opens-empty-panel-count-mismatch].
//
// NOTE on "sector": the breakdown's sector bucket (getSectorAllocationWithLookThrough)
// ALSO does ETF look-through — a fund with cached weights splits across real
// GICS sectors it has no OWN sector/fund_category value for at all. This map
// does not attempt to replicate that split (a fund row will not surface under
// one of its look-through sectors here) — see SECTOR_OWN_BUCKET_SQL below for
// the part this map DOES cover: a non-fund holding's (or an unweighted fund's)
// own bucket, including the sector→fund_category fallback.
//
// Since ruling R4 (2026-12-11) it is the twin of `analysisOwnSector` plus that
// fallback: a cash-equivalent fund is "Cash-equivalent funds"; a bond is its
// stored sector, else "Fixed Income" (its fund_category is not read); any
// other row keeps `sector ?? fund_category`, else "Unknown".
export const SECTOR_OWN_BUCKET_SQL = `CASE
    WHEN ${cashEquivalentSecuritySql("s")} THEN '${ANALYSIS_CASH_FUNDS_SECTOR}'
    WHEN LOWER(COALESCE(s.security_type, '')) = 'bond'
      THEN CASE WHEN TRIM(COALESCE(s.sector, '')) != '' THEN s.sector ELSE '${FIXED_INCOME_SECTOR}' END
    WHEN TRIM(COALESCE(s.sector, s.fund_category, '')) != ''
      THEN COALESCE(s.sector, s.fund_category)
    ELSE 'Unknown'
  END`;
const CLASSIFICATION_BUCKET_COLUMNS: Partial<Record<AllocationDimension, string>> = {
  fund_category: "COALESCE(s.fund_category, 'Unclassified')",
  // SQL twin of explodeHoldingBySector's non-look-through branch
  // (lib/compute/explode-sector.ts), specifically the `ownSector` decision
  // getSectorAllocationWithLookThrough feeds it via `analysisOwnSector` (ruling
  // R4 adds the cash-fund and bond arms, see above SECTOR_OWN_BUCKET_SQL; the
  // other rows keep this pre-R4 rule):
  //   JS:  candidate = sector ?? fundCategory   (nullish coalesce — only NULL/
  //                                               undefined fall through; an
  //                                               empty-string sector does NOT
  //                                               fall through to fund_category)
  //        bucket = candidate && candidate.trim() !== "" ? candidate
  //                 : (type === "bond" ? "Fixed Income" : "Unknown")
  //   SQL: COALESCE(sector, fund_category)      (SQLite COALESCE is likewise
  //                                               NULL-only, matching `??`)
  //        TRIM(...) != '' ? that value : bond ? 'Fixed Income' : 'Unknown'
  // No 'null'-literal guard on either side — explode-sector.ts has none, so a
  // security whose sector/fund_category literally reads the string "null"
  // renders (and must drill) as bucket "null", not silently normalized away.
  //
  // Before this, a Treasury (sector NULL, fund_category 'US Treasury') bucketed
  // in the breakdown as "US Treasury" via the fund_category fallback, but
  // getHoldingsInBucket filtered with plain `s.sector = ?` — which a NULL
  // sector can never match — so the drill-down panel opened with 0 holdings
  // for a row the breakdown itself said held several positions
  // [qa:analysis-sector-drilldown--us-treasury-row-8-positions-opens-empty-panel].
  sector: SECTOR_OWN_BUCKET_SQL,
  // NULLIF(...,'null') guards rows where an AI classify pass stored the
  // literal string "null" (prompt enums include a `null` token) — without
  // it the breakdown renders a category row literally labeled "null".
  geography: "COALESCE(NULLIF(s.geography, 'null'), 'Unknown')",
  // The legacy Claude classification fallback wrote bare cap-size labels
  // ("Large"/"Mid"/"Small") while every other source writes the "X Cap"
  // scheme — normalizeMarketCapCategory (lib/securities/normalize-market-cap.ts)
  // fixed the WRITE side, but rows classified before that fix keep their bare
  // label forever (Auto-Classify does not touch already-classified rows).
  // marketCapCategoryBucketSql is the SQL twin of that same normalizer
  // (single-sourced from its ALIASES table) so a legacy "Large" row collapses
  // into the same "Large Cap" bucket a freshly classified row lands in,
  // instead of fragmenting the Allocation donut and the drill-down into two
  // rows for one exposure [qa:analysis-market-cap--duplicate-size-buckets-and-tilts].
  market_cap_category: `COALESCE(NULLIF(${marketCapCategoryBucketSql("s.market_cap_category")}, 'null'), 'Unknown')`,
  style: "COALESCE(NULLIF(s.style, 'null'), 'Unknown')",
  // security_type FIRST: it is the canonical vocabulary (Stock/ETF/Bond/
  // Option/Mutual Fund). The raw-vendor asset_class column carries junk
  // synonyms ('equity', 'STK', 'OPT') that split one asset class across
  // parallel buckets — and 'equity'/'STK' even sit on ETF rows, so they
  // cannot be alias-mapped. asset_class survives only as a fallback for
  // rows with no security_type at all.
  asset_class: "COALESCE(NULLIF(s.security_type, ''), s.asset_class, 'Unknown')",
  security_type: "COALESCE(s.security_type, 'Unknown')",
  credit_rating: "COALESCE(s.credit_rating, 'Unrated')",
  account: "a.name",
  symbol: "s.symbol",
};

/**
 * Return the SQL expression the allocation breakdown uses to bucket a
 * classification dimension, aliased to `alias` (default `s`, the securities
 * table alias both the breakdown and drill-down queries use). Falls back to
 * `<alias>.<dimension>` for "sector" and any dimension with no explicit
 * COALESCE rule (factor columns, which drill-down resolves separately via
 * `security_factors`).
 */
export function classificationBucketSql(
  dimension: AllocationDimension,
  alias = "s"
): string {
  const expr = CLASSIFICATION_BUCKET_COLUMNS[dimension];
  if (!expr) return `${alias}.${dimension}`;
  // The map above is written against alias "s" (the breakdown's own alias).
  // Re-alias only when the caller asked for something else.
  //
  // CAUTION: this blanket `s.` → `<alias>.` rewrite is safe only because the
  // expressions the DRILL-DOWN can reach read the securities row alone. The map
  // also holds dimensions OUTSIDE lib/analysis/drillable-dimensions.ts's
  // DRILLABLE_CLASSIFICATION_DIMENSIONS (the single source drill-down.ts's
  // getHoldingsInBucket AND AnalysisView.tsx's row affordance both read) —
  // `account` (reads `a.name`, needing the accounts join), `credit_rating`
  // and `symbol`. Before widening that allow list, or adding a dimension
  // here whose expression touches another table, give getHoldingsInBucket
  // the matching join first: it composes this expression into its own WHERE
  // clause, where a missing join is a SQL error at best and a
  // silently-wrong bucket at worst.
  return alias === "s" ? expr : expr.replace(/\bs\./g, `${alias}.`);
}

/**
 * Classification dimensions where an OPTION's exposure belongs to its
 * UNDERLYING (an INTC LEAP is semiconductor / US / large-cap exposure, not
 * "Options") — the same inheritance the factor dimensions apply. The option's
 * own value stays the fallback when the underlying is missing or unclassified,
 * so unresolvable options still bucket as 'Options'. asset_class /
 * security_type intentionally keep the Options grouping.
 */
export const UNDERLYING_INHERIT_DIMENSIONS: ReadonlyArray<AllocationDimension> = [
  "fund_category",
  "geography",
  "market_cap_category",
  "style",
];

/** Does this dimension's group expression need the `s_u` (underlying) join? */
export function dimensionInheritsFromUnderlying(dimension: AllocationDimension): boolean {
  return UNDERLYING_INHERIT_DIMENSIONS.includes(dimension);
}

/**
 * The underlying's raw value as read by the inheritance CASE, vocabulary-
 * normalized where a dimension has a SQL twin normalizer. Only
 * market_cap_category has synonym fragmentation today ("Large" vs "Large
 * Cap") — without this, an option inheriting a bare label straight off the
 * underlying's raw column would land in a bucket the breakdown's OWN column
 * (which does normalize) never produces, splitting the option back out into
 * a "Large" row while the stock it tracks sits in "Large Cap".
 */
function normalizedUnderlyingValueSql(
  dimension: AllocationDimension,
  underlyingAlias: string
): string {
  const raw = `${underlyingAlias}.${dimension}`;
  return dimension === "market_cap_category" ? marketCapCategoryBucketSql(raw) : raw;
}

/**
 * The FULL bucket expression the allocation breakdown GROUPs by: the plain
 * `classificationBucketSql` column PLUS the option→underlying inheritance CASE
 * for the dimensions in `UNDERLYING_INHERIT_DIMENSIONS`.
 *
 * Exported — together with `underlyingInheritJoinSql`, which supplies the
 * `s_u` alias it references — because the drill-down filters classification
 * buckets through this SAME expression. Sharing only the bucket half left the
 * two queries disagreeing on OPTIONS: the breakdown counted an INTC LEAP under
 * geography "US" (inherited from INTC) while the drill-down, having no `s_u`
 * join, bucketed it "Unknown" — so drilling "US" came back short by exactly
 * the option rows and "Unknown" listed options the breakdown never put there.
 *
 * NULLIF on the underlying's value mirrors the standardColumns guard: an AI
 * classify pass can store the literal string "null" on the UNDERLYING (e.g.
 * IBIT style), and without it a held option inherits that string as a
 * user-facing bucket label. `normalizedUnderlyingValueSql` additionally
 * vocabulary-normalizes market_cap_category so a bare "Large" underlying
 * still lands in the same "Large Cap" bucket the breakdown's own column
 * produces.
 */
export function classificationGroupSql(
  dimension: AllocationDimension,
  alias = "s",
  underlyingAlias = "s_u"
): string {
  const own = classificationBucketSql(dimension, alias);
  if (!dimensionInheritsFromUnderlying(dimension)) return own;
  const inherited = `CASE WHEN LOWER(${alias}.security_type) = 'option'
           THEN COALESCE(NULLIF(${normalizedUnderlyingValueSql(dimension, underlyingAlias)}, 'null'), ${own})
           ELSE ${own} END`;
  if (!NOT_APPLICABLE_DIMENSIONS.includes(dimension)) return inherited;
  // Ruling R2: a bond, a bond fund or a cash fund (an option through its
  // underlying) has no market-cap size and no growth/value style. It is
  // `Not applicable`, ahead of any stored value, and is not a gap.
  return `CASE WHEN ${fixedIncomeOrCashHoldingSql(alias, underlyingAlias)}
           THEN '${NOT_APPLICABLE_LEVEL}'
           ELSE ${inherited} END`;
}

/**
 * The classification dimensions where a fixed-income-or-cash holding buckets
 * as `Not applicable` (ruling R2). Geography and Category are not here: a
 * Treasury is US, and its category is meaningful.
 */
export const NOT_APPLICABLE_DIMENSIONS: ReadonlyArray<AllocationDimension> = [
  "market_cap_category",
  "style",
];

/**
 * The factor bucket the factor Breakdown groups by AND its drill-down filters
 * on (one fragment, so a row and its panel never disagree): the stored level
 * (the security's, else its underlying's, else 'Unknown'). For the five
 * company-business factors (lib/factors.ts FIXED_INCOME_NOT_APPLICABLE_FACTORS)
 * a fixed-income-or-cash holding reads `Not applicable` instead (ruling R5).
 * DISPLAY ONLY: every caller of the factor Breakdown is the Diagnostics page;
 * getFactorHeatmap and everything that computes keep the stored levels.
 * Needs aliases `s`, `s_u` (underlyingInheritJoinSql), `sf`, `sf_u`.
 */
export function factorBucketSql(factor: FactorColumn): string {
  return withFactorNotApplicable(factor, `COALESCE(sf.${factor}, sf_u.${factor}, 'Unknown')`);
}

/**
 * The level a drill-down drawer tag shows: as factorBucketSql, but NULL (no
 * tag) where no level is stored. Same aliases.
 */
export function factorDisplayLevelSql(factor: FactorColumn): string {
  return withFactorNotApplicable(factor, `COALESCE(sf.${factor}, sf_u.${factor})`);
}

function withFactorNotApplicable(factor: FactorColumn, stored: string): string {
  if (!factorNotApplicableToFixedIncome(factor)) return stored;
  return `CASE WHEN ${fixedIncomeOrCashHoldingSql("s", "s_u")} THEN '${NOT_APPLICABLE_LEVEL}' ELSE ${stored} END`;
}

/** The join `classificationGroupSql`'s inheritance CASE needs in scope. */
export function underlyingInheritJoinSql(alias = "s", underlyingAlias = "s_u"): string {
  return `LEFT JOIN securities ${underlyingAlias} ON ${underlyingAlias}.symbol = ${alias}.underlying_symbol`;
}

/**
 * The factor-level joins `factorBucketSql` reads (`sf`, `sf_u`); needs
 * `underlyingInheritJoinSql()` (alias `s_u`) before it.
 */
const FACTOR_LEVEL_JOINS_SQL = `LEFT JOIN security_factors sf ON sf.security_id = s.id
           LEFT JOIN security_factors sf_u ON sf_u.security_id = s_u.id`;

/**
 * The WHERE conditions of the Breakdown's holdings universe: unmatured, a
 * live option, and the account scope (`undefined` is every account; a
 * defined empty list is NO accounts). Shared by getAllocationByDimension
 * and getFactorExposureSummary so the strip and the Breakdown read one
 * universe.
 */
function bookScopeConditions(accountIds: number[] | undefined): {
  conditions: string[];
  params: (string | number)[];
} {
  const conditions = [
    UNMATURED_SECURITY_SQL(),
    // An option past its ET expiration day is no longer a position.
    liveOptionExpirationSql("s"),
  ];
  const params: (string | number)[] = [];
  const scope = accountScopeCondition(accountIds);
  if (scope.condition !== null) {
    conditions.push(scope.condition);
    params.push(...scope.params);
  }
  return { conditions, params };
}

/**
 * One row per (account, security) holding with the columns
 * `resolveBookRowExposure` needs (`BookExposureRow`) plus the caller's
 * bucket columns: the same SELECT, joins and universe as the Breakdown's
 * non-sector branch (getAllocationByDimension keeps its copy inline for a
 * source pin; change both together). Read by the factor summary strip and
 * the heatmap direction. `joins` brings in whatever the bucket columns read
 * (the `s_u` inheritance join, the factor joins).
 */
function bookHoldingRowsSql(bucketColumns: string, joins: string, conditions: string[]): string {
  return `WITH ${latestHoldingsCte()}
      SELECT
        ${bucketColumns},
        h.account_id,
        s.id AS security_id,
        s.security_type,
        s.option_type,
        ${leverageIdentityColumnsSql(LEVERAGE_UNDERLYING_ALIAS)},
        ${LEVERAGE_UNDERLYING_ALIAS}.id AS underlying_security_id,
        ${HOLDING_VALUE_USD_SQL} AS mv
      FROM latest_holdings h
      JOIN accounts a ON a.id = h.account_id
      JOIN securities s ON s.id = h.security_id
      LEFT JOIN latest_prices lp ON lp.security_id = h.security_id
      LEFT JOIN fx_rates fx ON fx.currency = s.currency
      ${leverageUnderlyingJoinSql(LEVERAGE_UNDERLYING_ALIAS)}
      ${joins}
      WHERE ${conditions.join(" AND ")}`;
}

export function getAllocationByDimension(
  db: Database.Database,
  dimension: AllocationDimension,
  accountIds?: number[]
): AllocationEntry[] {
  // Sector gets ETF look-through (explodeHoldingBySector single source, same
  // as cash-deploy) so all sector surfaces agree — an ETF with cached
  // etf_sector_weights distributes across sectors instead of falling into a
  // single fund_category/Unknown bucket.
  if (dimension === "sector") {
    return getSectorAllocationWithLookThrough(db, accountIds);
  }
  // Option→underlying classification inheritance (and the `s_u` join it
  // needs) lives in classificationGroupSql / underlyingInheritJoinSql above,
  // so the drill-down can compose the IDENTICAL expression.
  const inheritsFromUnderlying = dimensionInheritsFromUnderlying(dimension);

  // For factor dimensions, use COALESCE(direct factor, underlying's factor, 'Unknown')
  const needsFactorJoin = isFactorDimension(dimension);
  const groupExpr = needsFactorJoin
    ? factorBucketSql(dimension)
    : classificationGroupSql(dimension);

  const underlyingJoin =
    needsFactorJoin || inheritsFromUnderlying ? underlyingInheritJoinSql() : "";
  const factorJoins = `${underlyingJoin}
    ${needsFactorJoin ? FACTOR_LEVEL_JOINS_SQL : ""}`;

  const { conditions, params } = bookScopeConditions(accountIds);

  // Per-holding rows (not SQL GROUP BY) so each row's delta-adjusted
  // exposure can be resolved in JS — options need Black-Scholes deltas from
  // computePortfolioGreeks, which SQL can't express. The SELECT stays inline
  // here (a source pin in tests/compute/exposure-cross-account-e1.test.ts
  // reads it); `bookHoldingRowsSql` below is its twin for the factor summary
  // strip and the heatmap direction, and tests/queries/
  // factor-exposure-summary.test.ts pins the two to the same figures.
  const rows = db
    .prepare(
      `WITH ${latestHoldingsCte()}
      SELECT
        ${groupExpr} AS group_name,
        h.account_id,
        s.id AS security_id,
        s.security_type,
        s.option_type,
        ${leverageIdentityColumnsSql(LEVERAGE_UNDERLYING_ALIAS)},
        ${LEVERAGE_UNDERLYING_ALIAS}.id AS underlying_security_id,
        ${HOLDING_VALUE_USD_SQL} AS mv
      FROM latest_holdings h
      JOIN accounts a ON a.id = h.account_id
      JOIN securities s ON s.id = h.security_id
      LEFT JOIN latest_prices lp ON lp.security_id = h.security_id
      LEFT JOIN fx_rates fx ON fx.currency = s.currency
      ${leverageUnderlyingJoinSql(LEVERAGE_UNDERLYING_ALIAS)}
      ${factorJoins}
      WHERE ${conditions.join(" AND ")}`
    )
    .all(...params) as Array<BookExposureRow & { group_name: string }>;

  const optionExposures = getOptionExposureMap(db, accountIds);
  // position_count is DISTINCT securities per bucket: a name held in two
  // accounts is one position, exactly as the drill-down panel lists it.
  // Long and short value net each SECURITY across accounts inside the row
  // first (owner ruling 2026-11-24, "net each name first"): a name long in one
  // account and short in another is one net position. A row is a bucket, so
  // an option stays in its own bucket; it is not moved into its stock's.
  const byGroup = new Map<
    string,
    {
      mv: number;
      exposure: number;
      bySecurityValue: Map<number, number>;
      securities: Set<number>;
      unmodelled: Set<number>;
    }
  >();
  let total = 0;
  for (const row of rows) {
    total += row.mv;
    const exposure = resolveBookRowExposure(row, optionExposures);
    const entry =
      byGroup.get(row.group_name) ??
      { mv: 0, exposure: 0, bySecurityValue: new Map<number, number>(), securities: new Set<number>(), unmodelled: new Set<number>() };
    entry.mv += row.mv;
    entry.bySecurityValue.set(row.security_id, (entry.bySecurityValue.get(row.security_id) ?? 0) + row.mv);
    if (exposure === null) entry.unmodelled.add(row.security_id);
    else entry.exposure += exposure;
    entry.securities.add(row.security_id);
    byGroup.set(row.group_name, entry);
  }
  const base = breakdownExposureBase(db, accountIds, rows, optionExposures);

  return [...byGroup.entries()]
    .map(([group_name, { mv, exposure, bySecurityValue, securities, unmodelled }]) => ({
      group_name,
      total_market_value: mv,
      ...longShortOfNetted(bySecurityValue),
      percentage: holdingsShare(mv, total),
      net_exposure: exposure,
      exposure_pct: exposurePct(exposure, base),
      leveraged_unmodelled_count: unmodelled.size,
      position_count: securities.size,
    }))
    .sort((a, b) => b.total_market_value - a.total_market_value);
}

/**
 * The underlying alias for the leverage identity join in the two allocation
 * readers (`s_u` is taken by the classification inheritance join).
 */
const LEVERAGE_UNDERLYING_ALIAS = "s_lev";

/**
 * The net-worth base the Breakdown's "Net exp %" divides by: the SAME
 * helpers, rows universe and rules as the Diagnostics badge
 * (getPortfolioExposureSummary), so the bucket shares sum to its net ratio.
 */
function breakdownExposureBase(
  db: Database.Database,
  accountIds: number[] | undefined,
  rows: BookExposureRow[],
  optionExposures: ReturnType<typeof getOptionExposureMap>
): number | null {
  const totals = totalBookExposure(rows, optionExposures);
  return exposureShareBase(exposureNetWorth(db, accountIds, rows), totals.gross);
}

function exposurePct(exposure: number, base: number | null): number | null {
  const share = exposureShare(exposure, base);
  return share === null ? null : share * 100;
}

/**
 * The Diagnostics factor summary strip (plan 2026-12-11-diagnostics-phase-bc.md,
 * unit B1; rulings B-R1 to B-R8). ONE query over the factor Breakdown's own
 * universe, scope rule, filters and joins (`bookHoldingRowsSql`,
 * `bookScopeConditions`), selecting every strip factor's bucket
 * (`factorBucketSql`) in one pass; each row's exposure is resolved once
 * (`resolveBookRowExposure`) and divided by the Breakdown's own base
 * (`breakdownExposureBase`) through the same conversion (`exposurePct`). So a
 * level's `netPct` IS the Breakdown's `exposure_pct` for that bucket, and a
 * tile's `topNetPct` is the sum of its top-tier rows.
 *
 *   - topLong / topOffset / topGross: the top tier's rows (`isFactorTopTier`
 *     on each row's OWN bucket, T-R3) netted BY NAME first (`exposureNameKey`,
 *     `nameNettedExposure`, T-R2): Σ positive names, Σ negative names, and
 *     long minus offset. A put on a name held long shrinks that name's line;
 *     net is unchanged by the netting;
 *   - topNames: every top-tier name whose net is not zero (|x| >= half a
 *     cent), with its group (T-R4), display symbol and link (T-R8) and, when
 *     it has two or more securities or any option, its legs (one per
 *     security, summed across accounts) with their estimate flags (T-R9);
 *     names that net to zero are counted (T-R11), rows with null exposure in
 *     the tier are counted per security (T-R10); a cash-equivalent fund
 *     (exposure 0 by rule) is in none of these, nor in topTierLevels;
 *   - notRatedGrossPct: Σ |exposure| in the Unknown bucket over Σ |exposure|
 *     of every modelled row, so a long and a short cannot cancel (B-R6);
 *   - a row with null exposure (a leveraged or inverse fund with no usable
 *     factor, or an option on one) is in no sum and counted once per
 *     security in `unmodelledCount` (B-R8);
 *   - estimatedVolOptions / unpricedUnderlyingOptions: distinct modelled
 *     option securities whose delta used the default volatility, or that
 *     fell to the market-value fallback (B-R7, OptionExposureMap provenance).
 *
 * Every percentage is null when the base is unusable (missing, zero,
 * negative, near-neutral; `exposureShareBase`), the not-rated share
 * included, so the strip never prints a share the Breakdown would not.
 */
export function getFactorExposureSummary(
  db: Database.Database,
  accountIds?: number[]
): FactorExposureSummary {
  const bucketColumns = [
    ...STRIP_FACTORS.map((f) => `${factorBucketSql(f)} AS bucket_${f}`),
    "s.symbol AS symbol",
    `${LEVERAGE_UNDERLYING_ALIAS}.symbol AS underlying_symbol_resolved`,
  ].join(",\n        ");
  const joins = `${underlyingInheritJoinSql()}
      ${FACTOR_LEVEL_JOINS_SQL}`;
  const { conditions, params } = bookScopeConditions(accountIds);
  const rows = db
    .prepare(bookHoldingRowsSql(bucketColumns, joins, conditions))
    .all(...params) as Array<
    BookExposureRow &
      Record<`bucket_${FactorColumn}`, string> & { symbol: string; underlying_symbol_resolved: string | null }
  >;

  const optionExposures = getOptionExposureMap(db, accountIds);
  const base = breakdownExposureBase(db, accountIds, rows, optionExposures);

  const perFactor = new Map(
    STRIP_FACTORS.map((f) => [
      f,
      {
        unknownGross: 0,
        levels: new Map<string, number>(),
        topLevels: new Set<string>(),
        topItems: [] as Array<{ name: number; exposure: number }>,
        topNames: new Map<number, TopTierNameAcc>(),
        topUnmodelled: new Set<number>(),
      },
    ])
  );
  let gross = 0;
  const unmodelled = new Set<number>();
  const estimatedVol = new Set<number>();
  const unpricedUnderlying = new Set<number>();

  for (const row of rows) {
    const exposure = resolveBookRowExposure(row, optionExposures);
    if (exposure === null) {
      unmodelled.add(row.security_id);
      // The Breakdown still lists the bucket (exposure 0, the fund counted).
      for (const f of STRIP_FACTORS) {
        const acc = perFactor.get(f)!;
        const level = row[`bucket_${f}`];
        if (!acc.levels.has(level)) acc.levels.set(level, 0);
        if (isFactorTopTier(level)) {
          acc.topLevels.add(level);
          acc.topUnmodelled.add(row.security_id);
        }
      }
      continue;
    }
    const isOption = (row.security_type ?? "").toLowerCase() === "option";
    let estimate: FactorLegEstimate | null = null;
    if (isOption) {
      if (optionExposures.usedPriceFallback(row.security_id)) {
        unpricedUnderlying.add(row.security_id);
        estimate = "no-underlying-price";
      } else if (optionExposures.usedDefaultVolatility(row.security_id)) {
        estimatedVol.add(row.security_id);
        estimate = "default-volatility";
      }
    }
    gross += Math.abs(exposure);
    const nameKey = exposureNameKey(row);
    // A cash-equivalent fund carries no exposure by rule: it is not a name
    // that nets to zero, so it stays out of every top-tier list and level.
    const isCash = isCashEquivalentSecurity(row);
    for (const f of STRIP_FACTORS) {
      const acc = perFactor.get(f)!;
      const level = row[`bucket_${f}`];
      acc.levels.set(level, (acc.levels.get(level) ?? 0) + exposure);
      if (isFactorTopTier(level) && !isCash) {
        acc.topLevels.add(level);
        acc.topItems.push({ name: nameKey, exposure });
        addTopTierLeg(acc.topNames, nameKey, row, isOption, exposure, estimate);
      }
      if (level === "Unknown") acc.unknownGross += Math.abs(exposure);
    }
  }

  const factors: FactorExposureSummaryRow[] = STRIP_FACTORS.map((factor) => {
    const acc = perFactor.get(factor)!;
    const top = nameNettedExposure(acc.topItems);
    let netZero = 0;
    const topNames: FactorTopTierName[] = [];
    for (const [securityId, name] of acc.topNames) {
      if (Math.abs(name.exposure) < NAME_NET_ZERO_USD) {
        netZero++;
        continue;
      }
      topNames.push(topTierNameView(securityId, name, base));
    }
    return {
      factor,
      topLongPct: exposurePct(top.long, base),
      topOffsetPct: exposurePct(top.short, base),
      topNetPct: exposurePct(top.long + top.short, base),
      topGrossPct: exposurePct(top.gross, base),
      topTierLevels: [...acc.topLevels].sort(byFactorRankHighFirst),
      topNames,
      topNetZeroCount: netZero,
      topUnmodelledCount: acc.topUnmodelled.size,
      notRatedGrossPct: base === null || gross === 0 ? null : (acc.unknownGross / gross) * 100,
      levels: [...acc.levels.entries()]
        .sort(([a], [b]) => byFactorRankHighFirst(a, b))
        .map(([level, exposure]) => ({ level, netPct: exposurePct(exposure, base) })),
    };
  });

  return {
    base,
    factors,
    unmodelledCount: unmodelled.size,
    estimatedVolOptions: estimatedVol.size,
    unpricedUnderlyingOptions: unpricedUnderlying.size,
  };
}

/** Factor levels highest first by FACTOR_SORT_RANK, ties A→Z. */
function byFactorRankHighFirst(a: string, b: string): number {
  return (FACTOR_SORT_RANK[b] ?? 0) - (FACTOR_SORT_RANK[a] ?? 0) || a.localeCompare(b);
}

/** A name whose summed exposure is under half a cent nets to zero (T-R11). */
const NAME_NET_ZERO_USD = 0.005;

/** One top-tier name while the summary sums it, keyed by `exposureNameKey`. */
interface TopTierNameAcc {
  symbol: string;
  group: FactorNameGroup;
  exposure: number;
  legs: Map<number, { label: string; isOption: boolean; exposure: number; estimate: FactorLegEstimate | null }>;
}

/**
 * Add one top-tier row to its name: the name's display symbol and group
 * from the row (T-R8, T-R4), the row's exposure to the name and to its leg
 * (one leg per security, summed across accounts).
 */
function addTopTierLeg(
  names: Map<number, TopTierNameAcc>,
  nameKey: number,
  row: BookExposureRow & { symbol: string; underlying_symbol_resolved: string | null },
  isOption: boolean,
  exposure: number,
  estimate: FactorLegEstimate | null
): void {
  let name = names.get(nameKey);
  if (!name) {
    // An option nets into its underlying's name when that row is on file
    // (exposureNameKey); with none it is its own name, shown as its contract.
    const resolved = isOption && row.underlying_security_id != null;
    const symbol = resolved
      ? (row.underlying_symbol_resolved ?? row.symbol)
      : isOption
        ? formatCompactOptionSymbol(row.symbol)
        : row.symbol;
    const type = ((isOption ? row.underlying_security_type : null) ?? row.security_type ?? "").toLowerCase();
    const group: FactorNameGroup = type === "etf" || type === "mutual fund" ? "fund" : "single";
    name = { symbol, group, exposure: 0, legs: new Map() };
    names.set(nameKey, name);
  }
  name.exposure += exposure;
  const leg = name.legs.get(row.security_id);
  if (leg) {
    leg.exposure += exposure;
    // One contract has one provenance in practice; never hide an estimate.
    leg.estimate = leg.estimate ?? estimate;
    return;
  }
  const label = isOption
    ? formatCompactOptionSymbol(row.symbol)
    : (row.security_type ?? "").toLowerCase() === "bond"
      ? "bond"
      : "shares";
  name.legs.set(row.security_id, { label, isOption, exposure, estimate });
}

/** The wire shape of one top-tier name: legs only for 2+ securities or any option (T-R8). */
function topTierNameView(securityId: number, name: TopTierNameAcc, base: number | null): FactorTopTierName {
  const legs = [...name.legs.entries()];
  const showLegs = legs.length >= 2 || legs.some(([, leg]) => leg.isOption);
  return {
    securityId,
    symbol: name.symbol,
    group: name.group,
    netPct: exposurePct(name.exposure, base),
    legs: showLegs
      ? legs
          // Shares and bonds first, then contracts, each A→Z by label.
          .sort(([, a], [, b]) => Number(a.isOption) - Number(b.isOption) || a.label.localeCompare(b.label))
          .map(
            ([legId, leg]): FactorTopTierLeg => ({
              securityId: legId,
              label: leg.label,
              netPct: exposurePct(leg.exposure, base),
              estimate: leg.estimate,
            })
          )
      : [],
  };
}

/** Σ positive and Σ negative of per-security values already netted across accounts. */
function longShortOfNetted(bySecurityValue: Map<number, number>): { long_value: number; short_value: number } {
  let long = 0;
  let short = 0;
  for (const value of bySecurityValue.values()) {
    if (value > 0) long += value;
    else if (value < 0) short += value;
  }
  return { long_value: long, short_value: short };
}

/** A bucket's share of the signed holdings total; no figure when that total is not positive. */
function holdingsShare(value: number, total: number): number | null {
  return total > 0 ? (value * 100) / total : null;
}

/**
 * Sector allocation with ETF look-through. Pulls per-security rows, then
 * splits each fund's market value across sectors via explodeHoldingBySector
 * (single source — also used by cash-deploy). Funds without cached weights
 * fall back to their own sector through `analysisOwnSector` (ruling R4): a
 * cash-equivalent fund is one "Cash-equivalent funds" part (cached weights
 * not read), a bond is its stored sector else Fixed Income, anything else
 * `sector ?? fund_category`.
 *
 * position_count is the count of DISTINCT securities with a part in that
 * sector bucket: a name held in two accounts counts once, and a fund's parts
 * are merged by normalised sector first (explodeHoldingByNormalizedSector).
 * A look-through fund still counts once in each sector it contributes to,
 * matching the sector drill-down row list.
 */
function getSectorAllocationWithLookThrough(
  db: Database.Database,
  accountIds?: number[]
): AllocationEntry[] {
  const conditions = [
    UNMATURED_SECURITY_SQL(),
    // An option past its ET expiration day is no longer a position.
    liveOptionExpirationSql("s"),
  ];
  const params: (string | number)[] = [];
  // `undefined` is every account; a defined empty list is NO accounts.
  const scope = accountScopeCondition(accountIds);
  if (scope.condition !== null) {
    conditions.push(scope.condition);
    params.push(...scope.params);
  }

  const rows = db
    .prepare(
      `WITH ${latestHoldingsCte()}
      SELECT
        h.account_id,
        s.id AS security_id,
        s.symbol,
        s.security_type,
        s.option_type,
        s.sector,
        ${leverageIdentityColumnsSql(LEVERAGE_UNDERLYING_ALIAS)},
        ${LEVERAGE_UNDERLYING_ALIAS}.id AS underlying_security_id,
        ${LEVERAGE_UNDERLYING_ALIAS}.symbol AS underlying_row_symbol,
        ${LEVERAGE_UNDERLYING_ALIAS}.sector AS underlying_row_sector,
        ${HOLDING_VALUE_USD_SQL} AS mv
      FROM latest_holdings h
      JOIN accounts a ON a.id = h.account_id
      JOIN securities s ON s.id = h.security_id
      LEFT JOIN latest_prices lp ON lp.security_id = h.security_id
      LEFT JOIN fx_rates fx ON fx.currency = s.currency
      ${leverageUnderlyingJoinSql(LEVERAGE_UNDERLYING_ALIAS)}
      WHERE ${conditions.join(" AND ")}`
    )
    .all(...params) as Array<
      BookExposureRow & {
        symbol: string;
        sector: string | null;
        underlying_row_symbol: string | null;
        underlying_row_sector: string | null;
      }
    >;

  const weights = getEtfSectorWeights(db);
  const optionExposures = getOptionExposureMap(db, accountIds);
  // Long / short net each security across accounts inside the sector row
  // first (owner ruling 2026-11-24), as in getAllocationByDimension.
  const bySector = new Map<
    string,
    {
      value: number;
      exposure: number;
      bySecurityValue: Map<number, number>;
      securities: Set<number>;
      unmodelled: Set<number>;
    }
  >();
  let total = 0;

  for (const r of rows) {
    total += r.mv;
    // Null: a flagged fund with no usable factor. Its value still splits
    // into its sectors; its exposure is left out and counted there.
    const rowExposure = resolveBookRowExposure(r, optionExposures);
    const parts = explodeHoldingForAnalysisSector(r, r.mv, weights);
    // A row valued at zero (no close, no cost basis) can still carry
    // exposure: an option whose underlying is priced has a delta. Its value
    // parts are all zero, so they cannot carry a share of that exposure;
    // split the EXPOSURE itself instead, an option through its underlying
    // (look-through weights and sector), so the Breakdown's net-exposure
    // column always sums to the badge's net (fix 12, 2026-11-24).
    // The own-sector decision is analysisOwnSector's (ruling R4), applied to
    // the identity being split: an option's underlying (its type and fund
    // category; the sector chain unchanged), else the row itself.
    const isOptionRow = (r.security_type ?? "").toLowerCase() === "option";
    const exposureIdentity =
      isOptionRow && r.underlying_row_symbol
        ? {
            symbol: r.underlying_row_symbol,
            security_type: r.underlying_security_type,
            fund_category: r.underlying_fund_category,
            sector: r.sector ?? r.fund_category ?? r.underlying_row_sector,
          }
        : r;
    const exposureParts =
      r.mv === 0 && rowExposure !== null && rowExposure !== 0
        ? explodeHoldingForAnalysisSector(exposureIdentity, rowExposure, weights)
        : null;
    if (exposureParts) {
      for (const part of exposureParts) {
        const entry =
          bySector.get(part.sector) ??
          { value: 0, exposure: 0, bySecurityValue: new Map<number, number>(), securities: new Set<number>(), unmodelled: new Set<number>() };
        entry.exposure += part.value;
        entry.securities.add(r.security_id);
        bySector.set(part.sector, entry);
      }
      continue;
    }
    for (const part of parts) {
      const entry =
        bySector.get(part.sector) ??
        { value: 0, exposure: 0, bySecurityValue: new Map<number, number>(), securities: new Set<number>(), unmodelled: new Set<number>() };
      entry.value += part.value;
      entry.bySecurityValue.set(r.security_id, (entry.bySecurityValue.get(r.security_id) ?? 0) + part.value);
      if (rowExposure === null) entry.unmodelled.add(r.security_id);
      else entry.exposure += r.mv !== 0 ? rowExposure * (part.value / r.mv) : 0;
      entry.securities.add(r.security_id);
      bySector.set(part.sector, entry);
    }
  }
  const base = breakdownExposureBase(db, accountIds, rows, optionExposures);

  return [...bySector.entries()]
    .map(([group_name, { value, exposure, bySecurityValue, securities, unmodelled }]) => ({
      group_name,
      total_market_value: value,
      ...longShortOfNetted(bySecurityValue),
      percentage: holdingsShare(value, total),
      net_exposure: exposure,
      exposure_pct: exposurePct(exposure, base),
      leveraged_unmodelled_count: unmodelled.size,
      position_count: securities.size,
    }))
    .sort((a, b) => b.total_market_value - a.total_market_value) as AllocationEntry[];
}

/**
 * Compute portfolio concentration metrics:
 * - HHI (Herfindahl-Hirschman Index): sum of squared position weights
 * - Effective positions: 1/HHI (how many equal-sized positions the portfolio behaves like)
 * - Top 10 positions by market value
 * - Concentration warnings
 */
export function getConcentrationMetrics(
  db: Database.Database,
  accountIds?: number[]
): ConcentrationMetrics {
  // ONE position universe, shared with the Risk Decomposition card
  // (lib/compute/risk.ts::computeConcentration). Both surfaces print a
  // Herfindahl and a "Behaves like ~N equal positions" sentence on the SAME
  // page, so they cannot be allowed to measure over two universes (qa:
  // analysis-diagnostics--two-herfindahl-values-same-page-regression-3).
  // Cross-account legs of one security are already summed into one whole
  // position in there (qa:
  // analysis-diagnostics--four-different-spy-weights-one-page-regression-2).
  const positions = getConcentrationUniverse(db, accountIds);

  // GROSS denominator over the WHOLE book, cash included (decision
  // 2026-09-22; owner ruling 2026-11-15). Cash equivalents form one bucket:
  // they dilute every weight, but they are never ranked, never warned about,
  // and stay out of the HHI's sum of squares (a riskless bucket adds no
  // single-name risk, so more cash lowers the index).
  // splitConcentrationUniverse is the one copy of this rule, shared with the
  // Risk Decomposition card (computeConcentration).
  const split = splitConcentrationUniverse(positions);
  const grossValue = split.grossValue;
  const cash = {
    market_value: split.cash.marketValue,
    weight_pct: split.cash.weight * 100,
    holding_count: split.cash.holdingCount,
  };
  const negative_cash = {
    market_value: split.negativeCash.marketValue,
    holding_count: split.negativeCash.holdingCount,
  };

  // <= 0, not === 0: the gross book is zero only when there is nothing to
  // measure, and then there is no weight denominator at all.
  // computeConcentration draws the same line (it returns herfindahl: null
  // there) so neither card ever prints an effective-position count the other
  // one doesn't.
  if (grossValue <= 0) {
    return {
      hhi: 0,
      effective_positions: 0,
      invested_hhi: 0,
      top_positions: [],
      cash,
      negative_cash,
      warnings: ["No positions with market value found."],
    };
  }

  // All cash: nothing single-name to measure. No warning either: holding
  // only cash is not a concentration problem.
  if (split.risky.length === 0) {
    return {
      hhi: 0,
      effective_positions: 0,
      invested_hhi: 0,
      top_positions: [],
      cash,
      negative_cash,
      warnings: [],
    };
  }

  const hhi = split.herfindahl ?? 0;
  const warnings: string[] = [];

  for (const pos of split.risky) {
    // |mv| / gross: a short's weight is its SIZE in the book, not a negative
    // share of it (decision 2026-09-22). The warning therefore compares and
    // prints the same gross figure — a 20%-of-book short is a 20% warning,
    // where the signed form skipped it entirely (−0.33 is not > 0.05).
    const weight = Math.abs(pos.marketValue) / grossValue;

    // Single position > 5% warning (risky positions only: cash is never a
    // single-name risk).
    if (weight > 0.05) {
      warnings.push(
        `${pos.symbol} is ${(weight * 100).toFixed(1)}% of portfolio`
      );
    }
  }

  const effective_positions = hhi > 0 ? 1 / hhi : 0;

  // HHI-based warnings
  if (hhi > 0.25) {
    warnings.unshift("Portfolio is highly concentrated (HHI > 0.25)");
  } else if (hhi > 0.15) {
    warnings.unshift("Portfolio is moderately concentrated (HHI > 0.15)");
  }

  // Top 10 risky positions. The market value keeps its SIGN (a short is
  // worth negative dollars and the chart says so); only the weight is gross
  // (decision 2026-09-22), over the whole book including cash.
  const top_positions = split.risky.slice(0, 10).map((p) => ({
    symbol: p.symbol,
    security_name: p.securityName,
    market_value: p.marketValue,
    weight_pct: (Math.abs(p.marketValue) / grossValue) * 100,
  }));

  return {
    // Published UNROUNDED. The card renders it with .toFixed(4) and the
    // effective-position sentence divides into it; the Risk Decomposition
    // card renders the same figure with .toFixed(3). Storing a 4-decimal
    // rounding here would make the two cards' 1/HHI disagree at a rounding
    // boundary on a diversified book (an HHI below 0.1 carries only three
    // significant digits at 4dp).
    hhi,
    effective_positions: Math.round(effective_positions * 10) / 10,
    invested_hhi: split.investedHerfindahl ?? 0,
    top_positions,
    cash,
    negative_cash,
    warnings,
  };
}

/**
 * Get classification coverage statistics.
 * Shows how many securities are classified vs unclassified,
 * broken down by classification source.
 */
export function getClassificationCoverage(
  db: Database.Database,
  accountIds?: number[]
): ClassificationCoverage {
  // Scope to securities with current holdings in the selected accounts
  // `undefined` is every account; a defined empty list is NO accounts.
  const { sql: holdingsFilter, params: holdingsParams } = accountScopeAndSql(accountIds);

  const activeSecuritiesCTE = `
    active_securities AS (
      SELECT DISTINCT h.security_id
      FROM holdings h
      JOIN securities s ON s.id = h.security_id
      WHERE ${latestHoldingsPredicate({ accountFilter: "", includeShorts: true })} ${holdingsFilter}
        AND ${liveOptionExpirationSql("s")}
    )
  `;

  const total = (
    db.prepare(`WITH ${activeSecuritiesCTE}
      SELECT COUNT(*) AS cnt FROM securities s
      WHERE s.id IN (SELECT security_id FROM active_securities)`)
      .get(...holdingsParams) as { cnt: number }
  ).cnt;

  const classified = (
    db.prepare(`WITH ${activeSecuritiesCTE}
      SELECT COUNT(*) AS cnt FROM securities s
      WHERE s.id IN (SELECT security_id FROM active_securities)
        AND s.classification_source IS NOT NULL`)
      .get(...holdingsParams) as { cnt: number }
  ).cnt;

  const bySource = db
    .prepare(
      `WITH ${activeSecuritiesCTE}
       SELECT COALESCE(s.classification_source, 'unclassified') AS source, COUNT(*) AS count
       FROM securities s
       WHERE s.id IN (SELECT security_id FROM active_securities)
       GROUP BY s.classification_source
       ORDER BY count DESC`
    )
    .all(...holdingsParams) as Array<{ source: string; count: number }>;

  const unclassifiedSecurities = db
    .prepare(
      `WITH ${activeSecuritiesCTE}
       SELECT s.id, s.symbol, s.name, s.security_type
       FROM securities s
       WHERE s.id IN (SELECT security_id FROM active_securities)
         AND s.classification_source IS NULL
       ORDER BY s.symbol`
    )
    .all(...holdingsParams) as ClassificationCoverage["unclassified_securities"];

  return {
    total,
    classified,
    unclassified: total - classified,
    coverage_pct: total > 0 ? Math.round((classified / total) * 1000) / 10 : 0,
    by_source: bySource,
    unclassified_securities: unclassifiedSecurities,
  };
}

/**
 * Compare holdings-derived market value against snapshot totals
 * to show how complete the analysis data is.
 */
export function getAnalysisDataCoverage(
  db: Database.Database,
  accountIds?: number[]
): AnalysisDataCoverage {
  // `undefined` is every account; a defined empty list is NO accounts.
  // The three filters below bind the same ids, one column each.
  const { sql: accountFilter, params: accountParams } = accountScopeAndSql(accountIds);
  const accountFilterSnap = accountScopeAndSql(accountIds, "ms.account_id").sql;
  const accountFilterAccounts = accountScopeAndSql(accountIds, "a.id").sql;

  // ONE basis per account (the two sides must agree on what "cash" is):
  //   • latest snapshot STATES a cash balance (Plaid / TWS) → invested value
  //     on both sides: snapshot total minus cash, and holdings minus
  //     cash-equivalent funds. A Plaid snapshot folds the sweep fund into its
  //     cash balance while the statement's sweep row stays a live holding —
  //     taking cash off the snapshot only let that sweep row stand in for a
  //     genuinely missing position of the same size.
  //   • latest snapshot has NO cash balance (statements store NULL) → we do
  //     not guess: whole value on both sides, every holding counted, and the
  //     account is named in `unknownCashAccounts` so the banner can say the
  //     gap may be cash.
  // Cash-equivalent identity is isCashEquivalentSecurity — never a symbol list.
  // Grouped by (account, identity) so the cash-equivalent test runs in JS on
  // the shared predicate while the sums and the freshness date stay in SQL.
  const holdingRows = db
    .prepare(
      `WITH ${latestHoldingsCte()}
      SELECT
        h.account_id,
        s.security_type,
        s.fund_category,
        COALESCE(SUM(${HOLDING_VALUE_USD_SQL}), 0) AS mv,
        MAX(h.as_of_date) AS latest_date
      FROM latest_holdings h
      JOIN securities s ON s.id = h.security_id
      LEFT JOIN latest_prices lp ON lp.security_id = h.security_id
      LEFT JOIN fx_rates fx ON fx.currency = s.currency
      WHERE ${UNMATURED_SECURITY_SQL()}
        AND ${liveOptionExpirationSql("s")}
        ${accountFilter}
      GROUP BY h.account_id, s.security_type, s.fund_category`
    )
    .all(...accountParams) as Array<{
      account_id: number;
      security_type: string | null;
      fund_category: string | null;
      mv: number;
      latest_date: string | null;
    }>;

  // Latest snapshot rows per account.
  const snapshotRows = db
    .prepare(
      `SELECT ms.account_id, a.name AS account_name, ms.total_value, ms.cash_value
       FROM monthly_snapshots ms
       JOIN accounts a ON a.id = ms.account_id
       WHERE ms.month_end_date = (
         SELECT MAX(ms2.month_end_date) FROM monthly_snapshots ms2
         WHERE ms2.account_id = ms.account_id
       )
       ${accountFilterSnap}
       ORDER BY a.name`
    )
    .all(...accountParams) as Array<{
      account_id: number;
      account_name: string;
      total_value: number | null;
      cash_value: number | null;
    }>;

  // An account is on the ex-cash basis only when EVERY latest snapshot row it
  // has states a cash balance.
  const cashStated = new Map<number, boolean>();
  const unknownCashAccounts: string[] = [];
  for (const row of snapshotRows) {
    const stated = row.cash_value != null;
    cashStated.set(row.account_id, (cashStated.get(row.account_id) ?? true) && stated);
    if (!stated && !unknownCashAccounts.includes(row.account_name)) {
      unknownCashAccounts.push(row.account_name);
    }
  }
  const exCash = (accountId: number): boolean => cashStated.get(accountId) === true;

  let snapshotTotal = 0;
  for (const row of snapshotRows) {
    const totalValue = row.total_value ?? 0;
    snapshotTotal += exCash(row.account_id) ? totalValue - (row.cash_value ?? 0) : totalValue;
  }

  let holdingsTotal = 0;
  // Freshness of every in-scope holding, cash-equivalent funds included.
  let holdingsDate: string | null = null;
  for (const row of holdingRows) {
    if (row.latest_date != null && (holdingsDate == null || row.latest_date > holdingsDate)) {
      holdingsDate = row.latest_date;
    }
    if (exCash(row.account_id) && isCashEquivalentSecurity(row)) continue;
    holdingsTotal += row.mv;
  }

  // Accounts with snapshots but no holdings
  const missingAccounts = db
    .prepare(
      `SELECT a.name FROM accounts a
       WHERE EXISTS (SELECT 1 FROM monthly_snapshots ms WHERE ms.account_id = a.id)
         AND NOT EXISTS (SELECT 1 FROM holdings h WHERE h.account_id = a.id AND h.quantity > 0)
         ${accountFilterAccounts}`
    )
    .all(...accountParams) as Array<{ name: string }>;

  return {
    holdingsTotal,
    snapshotTotal,
    coveragePct:
      snapshotTotal > 0
        ? Math.round((holdingsTotal / snapshotTotal) * 1000) / 10
        : 100,
    missingAccounts: missingAccounts.map((a) => a.name),
    holdingsDate,
    cashExcluded: [...cashStated.values()].some((stated) => stated),
    unknownCashAccounts,
  };
}

// ─── Factor heatmap + coverage ──────────────────────────────────

export interface FactorHeatmapRow {
  symbol: string;
  name: string | null;
  security_type: string | null;
  market_value: number;
  weight_pct: number;
  is_option: boolean;
  interest_rate_sensitive: string | null;
  growth_vs_value: string | null;
  cyclical: string | null;
  international_exposure: string | null;
  geopolitical_onshoring: string | null;
  tariff_exposure: string | null;
  ai_exposure: string | null;
  crypto_adjacent: string | null;
  regulatory_risk: string | null;
  factor_source: string | null;
  /**
   * Classification style (Growth / Value / Blend), the same field the
   * classification Breakdown buckets on; options inherit their underlying's.
   * DISPLAY ONLY: the heatmap shows a third "Blend" bucket from it. It never
   * feeds weights or tilts, which keep reading growth_vs_value.
   */
  style: string | null;
  /**
   * True when the holding is fixed income or cash (lib/compute/
   * fixed-income-or-cash.ts; an option through its underlying). The levels
   * above stay the STORED ones (computeMacroFactorTilts, the factor share
   * view and the narratives read them); only the DISPLAY shows
   * `Not applicable` for the five company-business factors, through
   * displayFactorLevel (lib/factors.ts). Ruling R5.
   */
  factor_not_applicable: boolean;
  /**
   * The row's direction by NET DELTA-ADJUSTED EXPOSURE (ruling B-R9): each
   * (account, security) holding resolved first (`resolveBookRowExposure`,
   * options at delta, a leveraged fund at its factor), then summed by the
   * heatmap's own key (symbol). "offset" when the sum is negative (a long
   * put, a short), "long" otherwise (a zero sum, such as a cash fund, is not
   * an offset). Null when any holding behind the row has no modelled
   * exposure (a leveraged or inverse fund with no usable factor): unknown,
   * never shown as neutral. DISPLAY ONLY: `market_value`, `weight_pct`, the
   * order and every reader of the weights (computeMacroFactorTilts, the
   * security page's factor share, the narratives) are unchanged (B-R5).
   * Present only when the caller asks (`getFactorHeatmap(db, ids,
   * { withDirection: true })`); absent means "not asked", never "long".
   */
  direction?: "long" | "offset" | null;
}

export interface FactorCoverage {
  totalHoldings: number;
  withFactors: number;
  coveragePct: number;
  bySource: Array<{ source: string; count: number }>;
}

/**
 * Get all positions with their factor values for the heatmap grid.
 * Options inherit factors from their underlying security.
 */
export function getFactorHeatmap(
  db: Database.Database,
  accountIds?: number[],
  options: {
    /**
     * Fill each row's `direction` (ruling B-R9). Opt-in: it resolves every
     * holding's delta exposure (the option Greeks), which the weight readers
     * (computeMacroFactorTilts, the security page's factor share, the
     * narratives) never need. Only the Diagnostics heatmap asks for it.
     */
    withDirection?: boolean;
  } = {}
): FactorHeatmapRow[] {
  // `undefined` is every account; a defined empty list is NO accounts (it
  // must never widen to the whole book).
  if (accountIds && accountIds.length === 0) return [];
  const conditions = [
    UNMATURED_SECURITY_SQL(),
    liveOptionExpirationSql("s"),
  ];
  const params: (string | number)[] = [];

  // `undefined` is every account; a defined empty list is NO accounts.
  const scope = accountScopeCondition(accountIds);
  if (scope.condition !== null) {
    conditions.push(scope.condition);
    params.push(...scope.params);
  }

  // Aggregate by symbol — same security across accounts has identical factors,
  // so we SUM market values and deduplicate to avoid duplicate React keys.
  const rows = db
    .prepare(
      `WITH ${latestHoldingsCte()}
      SELECT
        s.symbol,
        s.name,
        s.security_type,
        s.underlying_symbol,
        SUM(${HOLDING_VALUE_USD_SQL}) AS market_value,
        COALESCE(sf.interest_rate_sensitive, sf_u.interest_rate_sensitive) AS interest_rate_sensitive,
        COALESCE(sf.growth_vs_value, sf_u.growth_vs_value) AS growth_vs_value,
        COALESCE(sf.cyclical, sf_u.cyclical) AS cyclical,
        COALESCE(sf.international_exposure, sf_u.international_exposure) AS international_exposure,
        COALESCE(sf.geopolitical_onshoring, sf_u.geopolitical_onshoring) AS geopolitical_onshoring,
        COALESCE(sf.tariff_exposure, sf_u.tariff_exposure) AS tariff_exposure,
        COALESCE(sf.ai_exposure, sf_u.ai_exposure) AS ai_exposure,
        COALESCE(sf.crypto_adjacent, sf_u.crypto_adjacent) AS crypto_adjacent,
        COALESCE(sf.regulatory_risk, sf_u.regulatory_risk) AS regulatory_risk,
        COALESCE(sf.factor_source, sf_u.factor_source) AS factor_source,
        COALESCE(NULLIF(s.style, 'null'), NULLIF(s_u.style, 'null')) AS style,
        MAX(CASE WHEN ${fixedIncomeOrCashHoldingSql("s", "s_u")} THEN 1 ELSE 0 END) AS factor_not_applicable
      FROM latest_holdings h
      JOIN securities s ON s.id = h.security_id
      LEFT JOIN latest_prices lp ON lp.security_id = h.security_id
      LEFT JOIN fx_rates fx ON fx.currency = s.currency
      LEFT JOIN security_factors sf ON sf.security_id = s.id
      LEFT JOIN securities s_u ON s_u.symbol = s.underlying_symbol
      LEFT JOIN security_factors sf_u ON sf_u.security_id = s_u.id
      WHERE ${conditions.join(" AND ")}
      GROUP BY s.symbol
      ORDER BY market_value DESC`
    )
    .all(...params) as Array<{
      symbol: string;
      name: string | null;
      security_type: string | null;
      underlying_symbol: string | null;
      market_value: number;
      interest_rate_sensitive: string | null;
      growth_vs_value: string | null;
      cyclical: string | null;
      international_exposure: string | null;
      geopolitical_onshoring: string | null;
      tariff_exposure: string | null;
      ai_exposure: string | null;
      crypto_adjacent: string | null;
      regulatory_risk: string | null;
      factor_source: string | null;
      style: string | null;
      factor_not_applicable: number;
    }>;

  const totalValue = rows.reduce((sum, r) => sum + r.market_value, 0);
  const directions = options.withDirection
    ? heatmapDirectionBySymbol(db, accountIds, conditions, params)
    : null;

  return rows.map((r) => ({
    symbol: r.symbol,
    name: r.name,
    security_type: r.security_type,
    market_value: r.market_value,
    weight_pct: totalValue > 0 ? (r.market_value / totalValue) * 100 : 0,
    is_option: r.underlying_symbol !== null,
    interest_rate_sensitive: r.interest_rate_sensitive,
    growth_vs_value: r.growth_vs_value,
    cyclical: r.cyclical,
    international_exposure: r.international_exposure,
    geopolitical_onshoring: r.geopolitical_onshoring,
    tariff_exposure: r.tariff_exposure,
    ai_exposure: r.ai_exposure,
    crypto_adjacent: r.crypto_adjacent,
    regulatory_risk: r.regulatory_risk,
    factor_source: r.factor_source,
    style: r.style,
    factor_not_applicable: r.factor_not_applicable === 1,
    ...(directions ? { direction: directions.get(r.symbol) ?? null } : {}),
  }));
}

/**
 * The heatmap's direction per row key (symbol): exposure resolved PER
 * HOLDING (account and security, with the leverage identity
 * `resolveBookRowExposure` needs) over the heatmap's own universe, THEN
 * summed by symbol. Resolving after grouping would lose the account a
 * contract's delta belongs to and the leverage identity. A key with any
 * unmodelled holding is null.
 */
function heatmapDirectionBySymbol(
  db: Database.Database,
  accountIds: number[] | undefined,
  conditions: string[],
  params: (string | number)[]
): Map<string, "long" | "offset" | null> {
  const holdings = db
    .prepare(bookHoldingRowsSql("s.symbol AS heatmap_symbol", "", conditions))
    .all(...params) as Array<BookExposureRow & { heatmap_symbol: string }>;
  const optionExposures = getOptionExposureMap(db, accountIds);
  const sums = new Map<string, number | null>();
  for (const h of holdings) {
    const exposure = resolveBookRowExposure(h, optionExposures);
    const prior = sums.has(h.heatmap_symbol) ? sums.get(h.heatmap_symbol)! : 0;
    sums.set(h.heatmap_symbol, prior === null || exposure === null ? null : prior + exposure);
  }
  const out = new Map<string, "long" | "offset" | null>();
  for (const [symbol, sum] of sums) out.set(symbol, sum === null ? null : sum < 0 ? "offset" : "long");
  return out;
}

/**
 * Factor coverage: how many current holdings have factor data.
 */
export function getFactorCoverage(
  db: Database.Database,
  accountIds?: number[]
): FactorCoverage {
  const conditions = [
    UNMATURED_SECURITY_SQL(),
    liveOptionExpirationSql("s"),
  ];
  const params: (string | number)[] = [];

  // `undefined` is every account; a defined empty list is NO accounts.
  const scope = accountScopeCondition(accountIds);
  if (scope.condition !== null) {
    conditions.push(scope.condition);
    params.push(...scope.params);
  }

  const row = db
    .prepare(
      `WITH ${latestHoldingsCte()}
      SELECT
        COUNT(DISTINCT s.id) AS total,
        COUNT(DISTINCT CASE WHEN sf.security_id IS NOT NULL OR sf_u.security_id IS NOT NULL THEN s.id END) AS with_factors
      FROM latest_holdings h
      JOIN securities s ON s.id = h.security_id
      LEFT JOIN security_factors sf ON sf.security_id = s.id
      LEFT JOIN securities s_u ON s_u.symbol = s.underlying_symbol
      LEFT JOIN security_factors sf_u ON sf_u.security_id = s_u.id
      WHERE ${conditions.join(" AND ")}`
    )
    .get(...params) as { total: number; with_factors: number };

  // bySource must mirror the header grain: one counted source per HELD
  // security, with options inheriting their underlying's factor source when
  // they have no direct factor row.
  const bySource = db
    .prepare(
      `WITH ${latestHoldingsCte()},
         scoped_security_sources AS (
           SELECT DISTINCT
             s.id AS security_id,
             COALESCE(sf.factor_source, sf_u.factor_source, 'none') AS source,
             CASE WHEN sf.security_id IS NOT NULL OR sf_u.security_id IS NOT NULL THEN 1 ELSE 0 END AS has_factors
           FROM latest_holdings h
           JOIN securities s ON s.id = h.security_id
           LEFT JOIN security_factors sf ON sf.security_id = s.id
           LEFT JOIN securities s_u ON s_u.symbol = s.underlying_symbol
           LEFT JOIN security_factors sf_u ON sf_u.security_id = s_u.id
           WHERE ${conditions.join(" AND ")}
         )
       SELECT source, COUNT(*) AS count
       FROM scoped_security_sources
       WHERE has_factors = 1
       GROUP BY source
       ORDER BY count DESC`
    )
    .all(...params) as Array<{ source: string; count: number }>;

  return {
    totalHoldings: row.total,
    withFactors: row.with_factors,
    coveragePct:
      row.total > 0 ? Math.round((row.with_factors / row.total) * 1000) / 10 : 0,
    bySource,
  };
}
