"use client";

// The factor page's top-tier panel (rulings T-R6..T-R14): a factor's top tier
// (High and Very High, or the factor's own top levels) as net and gross, then
// the names that make it up, long and hedges. Every figure comes from
// factorTopTierPanelView; this file only lays it out.
import { Count, Pct } from "@/lib/privacy/components";
import type {
  FactorExposureSummaryRow,
  FactorLegEstimate,
  FactorTopTierName,
} from "@/lib/analysis/factor-summary-types";
import {
  FUND_IN_FULL_CAPTION,
  HEDGE_DEFINITION,
  NET_ZERO_SUFFIX,
  NOT_PROTECTION_TEXT,
  UNMEASURED_SUFFIX,
  factorTopTierPanelView,
  type TopTierListGroup,
} from "@/lib/analysis/factor-tile-view";
import { EmptySection } from "@/app/dashboard/components/EmptySection";
import { SymbolLink } from "@/app/dashboard/components/SymbolLink";

/** T-R9: why a leg's figure is an estimate. */
const ESTIMATE_REASON: Record<FactorLegEstimate, string> = {
  "default-volatility": "delta from an assumed volatility",
  "no-underlying-price": "no underlying price: valued by market value",
};

interface Props {
  /** Null when the factor summary failed to load (T-R7). */
  row: FactorExposureSummaryRow | null;
  label: string;
  baseUsable: boolean;
}

function NameRow({ name, hedge }: { name: FactorTopTierName; hedge: boolean }) {
  const hasEstimate = name.legs.some((leg) => leg.estimate != null);
  return (
    <li className="py-1.5 border-b border-edge/50 last:border-b-0">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0">
          <SymbolLink securityId={name.securityId} symbol={name.symbol} className="text-ink font-medium" />
          {hasEstimate && <span className="ml-2 text-xs text-ink-dim">includes an estimate</span>}
        </span>
        <span className="font-mono tabular-nums">
          <Pct value={name.netPct} digits={1} className={hedge ? "text-down" : "text-ink"} />
        </span>
      </div>
      {name.legs.length > 0 && (
        <div className="mt-0.5 text-xs text-ink-dim">
          {name.legs.map((leg, i) => (
            <span key={leg.securityId}>
              {i > 0 && " · "}
              {leg.label}{" "}
              <Pct
                value={leg.netPct}
                digits={1}
                className={leg.netPct != null && leg.netPct < 0 ? "text-down" : undefined}
              />
              {leg.estimate != null && (
                <>
                  {" "}
                  <abbr title={ESTIMATE_REASON[leg.estimate]} className="no-underline cursor-help">est.</abbr>
                </>
              )}
            </span>
          ))}
        </div>
      )}
    </li>
  );
}

function TierList({
  heading,
  groups,
  hedge,
  emptyText,
}: {
  heading: string;
  groups: TopTierListGroup[];
  hedge: boolean;
  emptyText: string;
}) {
  return (
    <div>
      <h4 className="text-sm font-medium text-ink mb-2 whitespace-nowrap!">{heading}</h4>
      {groups.length === 0 ? (
        <p className="text-sm text-ink-faint">{emptyText}</p>
      ) : (
        <div className="space-y-3">
          {groups.map((group) => (
            <div key={group.group}>
              <div className="flex items-baseline justify-between gap-3 text-xs text-ink-dim">
                <span>{group.title}</span>
                <span className="font-mono tabular-nums">
                  <Pct value={group.subtotalPct} digits={1} className={hedge ? "text-down" : undefined} />
                </span>
              </div>
              <ul className="text-sm">
                {group.names.map((name) => (
                  <NameRow key={name.securityId} name={name} hedge={hedge} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function FactorTopTierPanel({ row, label, baseUsable }: Props) {
  if (row === null) {
    return <EmptySection title={label} reason="Top-tier exposure could not be loaded." />;
  }
  const view = factorTopTierPanelView(row, { label, baseUsable });

  if (view.state !== "ok") {
    // The unmeasured sentence carries a count: it goes through <Count> so the
    // privacy toggle masks it (its stateText is null by design).
    const reason =
      view.state === "unmeasured" ? (
        <>
          <Count value={view.unmodelledCount} />{" "}{UNMEASURED_SUFFIX}
        </>
      ) : view.state === "empty" && view.netZeroCount > 0 ? (
        <>
          {view.stateText}{" "}
          <Count value={view.netZeroCount} />{" "}{NET_ZERO_SUFFIX}
        </>
      ) : (
        view.stateText
      );
    return <EmptySection title={view.title} reason={reason} />;
  }

  return (
    <section className="bg-panel border border-edge rounded-lg p-4">
      <h3 className="text-sm font-medium text-ink mb-3 whitespace-nowrap!">{view.title}</h3>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div>
          <div className="text-xs text-ink-dim">Net</div>
          <div className="text-2xl font-semibold text-ink tabular-nums">
            <Pct value={view.netPct} digits={1} />
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-dim">Gross</div>
          <div className="text-2xl font-semibold text-ink tabular-nums">
            <Pct value={view.grossPct} digits={1} />
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-dim">Long</div>
          <div className="text-lg text-ink tabular-nums">
            <Pct value={view.longPct} digits={1} />
          </div>
        </div>
        <div>
          <div className="text-xs text-ink-dim">Hedges &amp; shorts</div>
          <div className="text-lg tabular-nums">
            <Pct value={view.hedgePct} digits={1} className="text-down" />
          </div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-1 md:grid-cols-2 gap-6">
        <TierList heading="Long" groups={view.long} hedge={false} emptyText="No long names in this tier." />
        <TierList
          heading="Hedges & shorts"
          groups={view.hedges}
          hedge
          emptyText="No hedges or shorts in this tier."
        />
      </div>

      {(view.netZeroCount > 0 || view.unmodelledCount > 0) && (
        <ul className="mt-3 space-y-0.5 text-xs text-ink-dim">
          {view.netZeroCount > 0 && (
            <li>
              <Count value={view.netZeroCount} />{" "}{NET_ZERO_SUFFIX}
            </li>
          )}
          {view.unmodelledCount > 0 && (
            <li>
              <Count value={view.unmodelledCount} />{" "}{UNMEASURED_SUFFIX}
            </li>
          )}
        </ul>
      )}

      <p className="mt-3 text-xs text-ink-dim">
        {HEDGE_DEFINITION} {FUND_IN_FULL_CAPTION} {NOT_PROTECTION_TEXT}
      </p>
    </section>
  );
}

export default FactorTopTierPanel;
