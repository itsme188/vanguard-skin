"use client";

import Link from "next/link";
import { Count, Pct } from "@/lib/privacy/components";
import { FACTOR_LABELS, type FactorColumn } from "@/lib/factors";
import type { FactorExposureSummary } from "@/lib/analysis/factor-summary-types";
import {
  factorSummaryCountLines,
  factorTileView,
} from "@/lib/analysis/factor-tile-view";

interface Props {
  summary: FactorExposureSummary;
  scope: string;
}

/** Same param set AnalysisView's navigate() produces for this destination. */
function tileHref(scope: string, factor: string): string {
  const params = new URLSearchParams({
    view: "diagnostics",
    scope,
    mode: "factors",
    dimension: factor,
  });
  return `/dashboard/analysis?${params.toString()}`;
}

export function FactorSummaryStrip({ summary, scope }: Props) {
  const countLines = factorSummaryCountLines(summary);
  const baseMissing = summary.base == null;

  return (
    <div className="bg-panel border border-edge rounded-lg p-4">
      <h3 className="text-sm font-medium text-ink mb-3">Factor exposure at a glance</h3>
      {baseMissing && (
        <p className="text-xs text-ink-dim mb-3">Net worth not on file</p>
      )}
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {summary.factors.map((row) => {
          const label = FACTOR_LABELS[row.factor as FactorColumn] ?? row.factor;
          const view = factorTileView(row, { label });
          return (
            <Link
              key={row.factor}
              href={tileHref(scope, row.factor)}
              className="block rounded-lg bg-raised/50 border border-edge p-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold"
            >
              <div className="text-xs text-ink-dim">{view.label}</div>
              <div className="text-xl font-medium text-ink tabular-nums">
                <Pct value={view.headlinePct} digits={1} />
              </div>
              <div className="text-xs text-ink-dim">{view.headlineCaption}</div>
              {view.split && (
                <div className="mt-1 text-xs text-ink-dim">
                  long <Pct value={view.split.longPct} digits={1} />
                  {view.split.offsetPct !== 0 && (
                    <>
                      {" · offset "}
                      <Pct value={view.split.offsetPct} digits={1} className="text-down" />
                    </>
                  )}
                </div>
              )}
              {view.notRated && (
                <div className="mt-1 text-xs text-ink-dim">
                  Not rated: <Pct value={view.notRated.pct} digits={0} /> of gross exposure
                </div>
              )}
            </Link>
          );
        })}
      </div>
      <p className="mt-3 text-xs text-ink-dim">
        Net exposure as % of net worth, options at delta: the same measure as the Factor
        Exposure breakdown. Offset is puts and shorts on names in that tier. The heatmap weighs by market value. An index option counts under
        the index&apos;s own rating. This is exposure, not protection in a sell-off.
      </p>
      {countLines.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-xs text-ink-dim">
          {countLines.map((line) => (
            <li key={line.key}>
              <Count value={line.count} /> {line.text}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default FactorSummaryStrip;
