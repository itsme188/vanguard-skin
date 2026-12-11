// The wire shape of the Diagnostics factor summary strip (plan
// docs/superpowers/plans/2026-12-11-diagnostics-phase-bc.md, B1/B2).
// Import-free on purpose: the server reader (lib/queries/analysis.ts
// getFactorExposureSummary) and the client strip both import these types,
// and a client file may not value-import server code.
//
// Every *Pct is in PERCENT units (5.5 means 5.5%), the same units as the
// Breakdown's `exposure_pct`, and is null when the net-worth base is unusable
// (missing, zero, negative or near-neutral: the Breakdown's own rule).

/** One factor's tile figures. `factor` is a FactorColumn key (lib/factors.ts). */
export interface FactorExposureSummaryRow {
  factor: string;
  /** Σ positive row exposure in the factor's top tier, % of net worth. */
  topLongPct: number | null;
  /** Σ negative row exposure in the top tier (puts, shorts): ≤ 0. */
  topOffsetPct: number | null;
  /** topLongPct + topOffsetPct: equals the Breakdown's top-tier rows summed. */
  topNetPct: number | null;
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
