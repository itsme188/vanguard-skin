// The wire shape of the Diagnostics factor summary strip (plan
// docs/superpowers/plans/2026-12-11-diagnostics-phase-bc.md, B1/B2).
// Import-free on purpose: the server reader (lib/queries/analysis.ts
// getFactorExposureSummary) and the client strip both import these types,
// and a client file may not value-import server code.
//
// Every *Pct is in PERCENT units (5.5 means 5.5%), the same units as the
// Breakdown's `exposure_pct`, and is null when the net-worth base is unusable
// (missing, zero, negative or near-neutral: the Breakdown's own rule).

/** "fund" when the name's type (an option's underlying's) is ETF or Mutual Fund (T-R4). */
export type FactorNameGroup = "single" | "fund";

/** Why a leg's exposure is an estimate (T-R9): the engine's own provenance. */
export type FactorLegEstimate = "default-volatility" | "no-underlying-price";

/** One security inside a top-tier name, summed across accounts (T-R8). */
export interface FactorTopTierLeg {
  securityId: number;
  /** Server-formatted: compact option symbol, "bond" or "shares" (T-R8). */
  label: string;
  netPct: number | null;
  estimate: FactorLegEstimate | null;
}

/** One name in a factor's top tier, netted across its rows in the tier (T-R2). */
export interface FactorTopTierName {
  /** Link target (T-R8): exposureNameKey, i.e. the underlying's id for an option with a resolved underlying. */
  securityId: number;
  /** Display symbol (T-R8). */
  symbol: string;
  group: FactorNameGroup;
  netPct: number | null;
  /** Empty unless the name has 2+ securities or any option leg (T-R8). */
  legs: FactorTopTierLeg[];
}

/** One factor's tile figures. `factor` is a FactorColumn key (lib/factors.ts). */
export interface FactorExposureSummaryRow {
  factor: string;
  /** Σ positive NAME exposure in the factor's top tier, name-netted (T-R2), % of net worth. */
  topLongPct: number | null;
  /** Σ negative NAME exposure in the top tier, name-netted (T-R2): ≤ 0. */
  topOffsetPct: number | null;
  /** topLongPct + topOffsetPct: equals the Breakdown's top-tier rows summed. */
  topNetPct: number | null;
  /** topLongPct − topOffsetPct: Long − Hedges, name-netted (T-R2). */
  topGrossPct: number | null;
  /**
   * The top-tier levels present in this factor, highest first (FACTOR_SORT_RANK).
   * Includes a level held only by unmeasurable rows (topUnmodelledCount), so the
   * panel's "unmeasured" state still has a tier caption. A cash-equivalent fund
   * (no exposure by rule) adds no level.
   */
  topTierLevels: string[];
  /** Every top-tier name whose net is not zero (T-R11), unsorted. */
  topNames: FactorTopTierName[];
  /** Top-tier names whose rows net to exactly zero (T-R11): in neither list. */
  topNetZeroCount: number;
  /** Distinct securities in the top tier whose exposure is null (T-R10): in no figure. */
  topUnmodelledCount: number;
  /**
   * The Unknown bucket's GROSS exposure (Σ |row exposure|) as % of the scope's
   * gross exposure (Σ |row exposure| over every modelled row). Non-cancelling.
   * Null when gross exposure is zero.
   */
  notRatedGrossPct: number | null;
  /** Every bucket of this factor with its net exposure, Breakdown parity. */
  levels: Array<{ level: string; netPct: number | null }>;
}

export interface FactorExposureSummary {
  /** The net-worth base in USD, or null when unusable. */
  base: number | null;
  /** One row per strip factor, in STRIP_FACTORS order (lib/factors.ts). */
  factors: FactorExposureSummaryRow[];
  /** Distinct securities whose exposure is null (leverage factor unknown): in no sum. */
  unmodelledCount: number;
  /** Distinct option securities whose delta used the default volatility. */
  estimatedVolOptions: number;
  /** Distinct option securities valued by the market-value fallback (no underlying price). */
  unpricedUnderlyingOptions: number;
}
