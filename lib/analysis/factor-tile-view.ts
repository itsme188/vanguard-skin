// View helper for the Diagnostics factor summary strip (plan B2). Pure and
// import-free of server code: type-only imports only.
import type {
  FactorExposureSummary,
  FactorExposureSummaryRow,
  FactorNameGroup,
  FactorTopTierName,
} from "@/lib/analysis/factor-summary-types";
import { FACTOR_SORT_RANK } from "@/lib/factors";

/** T-R5: read by the strip note and the panel. */
export const FUND_IN_FULL_CAPTION =
  "A fund counts in full under its own rating: a put on a sector fund counts as a full hedge here, and the names inside a broad fund rated lower count as none. Look-through by fund holdings is not built yet.";
/** T-R6. */
export const HEDGE_DEFINITION =
  "Hedges & shorts are names whose exposure is negative after netting each name: for example long puts, short shares, short calls or an inverse fund.";
/** T-R13. */
export const BASE_UNUSABLE_TEXT =
  "Exposure shares are not shown: net worth is missing, zero, negative, or too small next to gross exposure.";
export const NOT_PROTECTION_TEXT =
  "This is exposure at today's delta, not protection in a sell-off.";
/**
 * T-R10: the words after the count of unmeasured positions. The count is never
 * baked into a string (it must go through <Count> for privacy): render
 * <Count value={unmodelledCount} /> + " " + UNMEASURED_SUFFIX.
 */
export const UNMEASURED_SUFFIX =
  "positions rated in this tier could not be measured and are left out.";

/** The top-tier levels present, highest first, joined by " and "; null when none. */
function tierLevelsText(levels: string[]): string | null {
  if (levels.length === 0) return null;
  const ranked = [...levels].sort(
    (a, b) => (FACTOR_SORT_RANK[b] ?? 0) - (FACTOR_SORT_RANK[a] ?? 0),
  );
  return ranked.join(" and ");
}

/** T-R6: "rated Very High and High", or "rated in the top tier" with none. */
export function tierCaption(levels: string[]): string {
  const text = tierLevelsText(levels);
  return text == null ? "rated in the top tier" : `rated ${text}`;
}

/** B-R6: Not rated shows at this share of gross exposure or more. */
export const NOT_RATED_SHOW_AT_PCT = 5;

export interface FactorTileView {
  label: string;
  /** Net top-tier exposure, % of net worth. Null when the base is unusable. */
  headlinePct: number | null;
  headlineCaption: string;
  /** True when the headline cannot be computed (net worth missing). */
  baseMissing: boolean;
  /** Gross = long minus hedges (T-R2). Null when unusable. */
  grossPct: number | null;
  /** Σ negative fund names (T-R4); null when no fund name is negative. */
  fundHedgePct: number | null;
  /** Null when there is nothing to split. hedgePct is ≤ 0; 0 means long only. */
  split: { longPct: number; hedgePct: number } | null;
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
  const hedgePct = nz(row.topOffsetPct);
  const split = longPct === 0 && hedgePct === 0 ? null : { longPct, hedgePct };
  const fundNegatives = row.topNames.filter(
    (n) => n.group === "fund" && n.netPct != null && n.netPct < 0,
  );
  const fundHedgePct =
    fundNegatives.length === 0
      ? null
      : fundNegatives.reduce((a, n) => a + nz(n.netPct), 0);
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
    headlineCaption: tierCaption(row.topTierLevels),
    baseMissing: row.topNetPct == null,
    grossPct: row.topGrossPct,
    fundHedgePct,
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

export interface TopTierListGroup {
  group: FactorNameGroup;
  title: "Single securities" | "Funds (ETFs and mutual funds)";
  subtotalPct: number | null;
  names: FactorTopTierName[];
}

/** The words after the zero-net count (shared by the ok and empty states). */
export const NET_ZERO_SUFFIX = "names net to zero";

export interface FactorTopTierPanelView {
  title: string;
  state: "ok" | "base-unusable" | "empty" | "unmeasured";
  /** Null for "ok" and for "unmeasured" (that sentence carries a count: see UNMEASURED_SUFFIX). */
  stateText: string | null;
  netPct: number | null;
  grossPct: number | null;
  longPct: number | null;
  hedgePct: number | null;
  long: TopTierListGroup[];
  hedges: TopTierListGroup[];
  netZeroCount: number;
  unmodelledCount: number;
}

const GROUP_ORDER: Array<{ group: FactorNameGroup; title: TopTierListGroup["title"] }> = [
  { group: "single", title: "Single securities" },
  { group: "fund", title: "Funds (ETFs and mutual funds)" },
];

function buildGroups(
  names: FactorTopTierName[],
  dir: 1 | -1,
  usable: boolean,
): TopTierListGroup[] {
  const out: TopTierListGroup[] = [];
  for (const { group, title } of GROUP_ORDER) {
    const inGroup = names
      .filter((n) => n.group === group)
      .sort(
        (a, b) =>
          (dir === 1 ? nz(b.netPct) - nz(a.netPct) : nz(a.netPct) - nz(b.netPct)) ||
          a.symbol.localeCompare(b.symbol),
      );
    if (inGroup.length === 0) continue;
    out.push({
      group,
      title,
      subtotalPct: usable ? inGroup.reduce((a, n) => a + nz(n.netPct), 0) : null,
      names: inGroup,
    });
  }
  return out;
}

/** T-R6, T-R10..T-R14: the top-tier panel's view of one factor. */
export function factorTopTierPanelView(
  row: FactorExposureSummaryRow,
  opts: { label: string; baseUsable: boolean },
): FactorTopTierPanelView {
  const usable = opts.baseUsable;
  const levelsText = tierLevelsText(row.topTierLevels);
  const title = `${opts.label}: ${levelsText ?? "top tier"}`;
  const unmodelledCount = row.topUnmodelledCount;
  const hasNames = row.topNames.length > 0;

  let state: FactorTopTierPanelView["state"] = "ok";
  let stateText: string | null = null;
  if (!usable) {
    state = "base-unusable";
    stateText = BASE_UNUSABLE_TEXT;
  } else if (!hasNames && unmodelledCount === 0) {
    state = "empty";
    stateText =
      row.topNetZeroCount > 0
        ? `Every name ${tierCaption(row.topTierLevels)} in this scope nets to zero.`
        : `No positions ${tierCaption(row.topTierLevels)} in this scope.`;
  } else if (!hasNames) {
    state = "unmeasured";
  }

  // Without a usable base no name has a sign: build no lists, the state text
  // carries the message.
  const longNames = usable ? row.topNames.filter((n) => nz(n.netPct) > 0) : [];
  const hedgeNames = usable ? row.topNames.filter((n) => nz(n.netPct) < 0) : [];

  return {
    title,
    state,
    stateText,
    netPct: usable ? row.topNetPct : null,
    grossPct: usable ? row.topGrossPct : null,
    longPct: usable ? row.topLongPct : null,
    hedgePct: usable ? row.topOffsetPct : null,
    long: buildGroups(longNames, 1, usable),
    hedges: buildGroups(hedgeNames, -1, usable),
    netZeroCount: row.topNetZeroCount,
    unmodelledCount,
  };
}
