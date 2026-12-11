// View helper for the Diagnostics factor summary strip (plan B2). Pure and
// import-free of server code: type-only imports only.
import type {
  FactorExposureSummary,
  FactorExposureSummaryRow,
} from "@/lib/analysis/factor-summary-types";

/** B-R6: Not rated shows at this share of gross exposure or more. */
export const NOT_RATED_SHOW_AT_PCT = 5;

export interface FactorTileView {
  label: string;
  /** Net top-tier exposure, % of net worth. Null when the base is unusable. */
  headlinePct: number | null;
  headlineCaption: string;
  /** True when the headline cannot be computed (net worth missing). */
  baseMissing: boolean;
  /** Null when there is nothing to split. offsetPct is ≤ 0; 0 means long only. */
  split: { longPct: number; offsetPct: number } | null;
  /** B-R6: gross-based, non-cancelling. */
  notRated: { pct: number } | null;
}

const nz = (v: number | null | undefined): number =>
  v != null && Number.isFinite(v) ? v : 0;

export function factorTileView(
  row: FactorExposureSummaryRow,
  opts: { label: string },
): FactorTileView {
  const longPct = nz(row.topLongPct);
  const offsetPct = nz(row.topOffsetPct);
  const split = longPct === 0 && offsetPct === 0 ? null : { longPct, offsetPct };
  const notRatedPct = row.notRatedGrossPct;
  const notRated =
    notRatedPct != null &&
    Number.isFinite(notRatedPct) &&
    notRatedPct >= NOT_RATED_SHOW_AT_PCT
      ? { pct: notRatedPct }
      : null;
  return {
    label: opts.label,
    headlinePct: row.topNetPct,
    headlineCaption: "rated High or above",
    baseMissing: row.topNetPct == null,
    split,
    notRated,
  };
}

export interface FactorSummaryCountLine {
  key: "estimatedVol" | "unpricedUnderlying" | "unmodelled";
  count: number;
  /** Words after the count: render as <Count value={count} /> + " " + text. */
  text: string;
}

/** B-R7 and B-R8 lines, each only when its count is above zero. */
export function factorSummaryCountLines(
  summary: FactorExposureSummary,
): FactorSummaryCountLine[] {
  const lines: FactorSummaryCountLine[] = [];
  if (summary.estimatedVolOptions > 0) {
    lines.push({
      key: "estimatedVol",
      count: summary.estimatedVolOptions,
      text: "options use an estimated volatility",
    });
  }
  if (summary.unpricedUnderlyingOptions > 0) {
    lines.push({
      key: "unpricedUnderlying",
      count: summary.unpricedUnderlyingOptions,
      text: "options have no underlying price",
    });
  }
  if (summary.unmodelledCount > 0) {
    lines.push({
      key: "unmodelled",
      count: summary.unmodelledCount,
      text: "positions not counted (leverage factor unknown)",
    });
  }
  return lines;
}
