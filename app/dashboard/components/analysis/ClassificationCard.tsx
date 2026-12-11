"use client";

import { CHIP_TONE_TEXT } from "@/app/dashboard/components/chip-tone-text";
import { PERCENT_BASIS } from "@/lib/analysis/percent-bases";
import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useToast } from "../Toast";
import { Count, Money, Pct, PrivateText, usePrivateFormatter } from "@/lib/privacy/components";
import { usePrivacy } from "@/lib/privacy/context";
import {
  ResponsiveContainer,
  BarChart,
  Bar,
  XAxis,
  YAxis,
  Tooltip,
} from "recharts";
import type { ConcentrationMetrics, ClassificationCoverage } from "@/lib/queries/analysis";
import { interpretHHI, effectivePositionsFromHHI } from "@/lib/analysis/interpret";
import { displaySecurityName } from "@/lib/format";
import apiFetch from "@/lib/http/apiFetch";
import { networkFailureMessage, readMutationResult } from "@/lib/ui/mutation-result";

interface Props {
  concentration: ConcentrationMetrics;
  coverage: ClassificationCoverage;
}

/**
 * Plain-language names for the stored method values behind the two coverage
 * legends: `securities.classification_source` (Classification card) and
 * `security_factors.factor_source` (Factor Coverage card), plus the two
 * placeholders the coverage queries emit for a missing value. The one mapping
 * for both legends: never print the stored value itself.
 */
export const CLASSIFICATION_METHOD_LABELS: Record<string, string> = {
  static_lookup: "reference table",
  auto: "automatic",
  auto_option: "from the option's underlying",
  auto_ai: "AI classified",
  auto_default: "default for the security type",
  csv_import: "from a CSV import",
  manual: "set by hand",
  unclassified: "unclassified",
  none: "no method recorded",
};

/** Label for a stored method value. An unknown value reads as spaced words. */
export function classificationMethodLabel(source: string | null | undefined): string {
  const key = (source ?? "").trim().toLowerCase();
  if (key === "") return CLASSIFICATION_METHOD_LABELS.none;
  return CLASSIFICATION_METHOD_LABELS[key] ?? key.replace(/[_-]+/g, " ");
}

/**
 * What this card's "classified" means, next to the two other figures on the
 * page it gets read against. The card counts SECURITIES that have a recorded
 * category / geography / size / style pass. The Sector breakdown reads the
 * sector field, which has its own source. Portfolio Tilts weigh by VALUE.
 * Since ruling R2/R3 (2026-12-11) a bond, bond fund or cash fund reads
 * "Not applicable" for size and style in both the Breakdown and the Tilts,
 * so the Tilts' Unclassified share is only holdings still missing a value.
 * Three measures, so the copy names each one; no figure changes.
 */
export const CLASSIFICATION_MEASURE_NOTE =
  "Classified here means a category, geography, size and style pass is on record for the security. Sector comes from a separate source, so the Sector breakdown can place a name this card lists as unclassified. Bonds, bond funds and cash funds have no size or style, so the Breakdown and Portfolio Tilts show them as Not applicable. Tilts weigh by value; their Unclassified share is holdings with no size or style on record yet.";

function wireCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function securitiesNoun(n: number): string {
  return n === 1 ? "security" : "securities";
}

/** The skipped names not held now, as a clause; empty when there are none. */
function notHeldClause(notHeld: number): string {
  return notHeld > 0
    ? `${notHeld} ${securitiesNoun(notHeld)} you do not hold now ${notHeld === 1 ? "was" : "were"} not sent to the AI`
    : "";
}

/**
 * The line shown after an Auto-Classify run that found nothing to do. Names
 * not held now are never sent to the AI, so a click cannot clear them; they
 * are mentioned, not reported as a failure.
 */
export function classifyNoOpSummary(notHeldSkippedCount: unknown): string {
  const base = "Nothing to classify — every held security already has sector/fund classifications.";
  const clause = notHeldClause(wireCount(notHeldSkippedCount));
  return clause ? `${base} ${clause}.` : base;
}

/**
 * The line shown after an Auto-Classify run that did some work. Two
 * populations: the rule-based pass reads every security ever imported (its
 * tally is in "Classified" and "already classified"), while the AI is asked
 * only about current holdings, as this card counts them. So the line names
 * the held names still unclassified and why, and the names not held that
 * were not sent to the AI, never one blended "couldn't be classified" count.
 * `heldUnclassifiedBefore` is the card's own list length before the run;
 * pass null in privacy mode, which also withholds the held count.
 */
export function classifyRunSummary(
  result: {
    classified?: unknown;
    skipped?: unknown;
    heldUnresolvedCount?: unknown;
    notHeldSkippedCount?: unknown;
  },
  aiErrors: string[],
  heldUnclassifiedBefore: number | null,
): string {
  const classified = wireCount(result.classified);
  const skipped = wireCount(result.skipped);
  const heldLeft = wireCount(result.heldUnresolvedCount);
  const notHeld = wireCount(result.notHeldSkippedCount);
  const parts = [
    `Classified ${classified} ${securitiesNoun(classified)} (the rule-based pass reads every security ever imported; the AI is asked only about current holdings)`,
    `${skipped} already classified`,
  ];
  if (heldLeft > 0) {
    const why = aiErrors.length > 0 ? "the AI step hit an error" : "the AI gave no usable answer for them";
    parts.push(
      heldUnclassifiedBefore == null
        ? `some held securities are still unclassified: ${why}`
        : `${heldLeft} held ${securitiesNoun(heldLeft)} ${heldLeft === 1 ? "is" : "are"} still unclassified: ${why}`,
    );
  }
  const clause = notHeldClause(notHeld);
  if (clause) parts.push(clause);
  parts.push(
    heldUnclassifiedBefore != null && heldUnclassifiedBefore > 0
      ? `this card counts current holdings only and listed ${heldUnclassifiedBefore} unclassified before the run`
      : "this card counts current holdings only",
  );
  // Surface the AI batch failure instead of swallowing it — a silent
  // aiErrors[] left the classify step hard-failing on every run with
  // no visible signal (qa:analysis-classification--auto-classify-swallows-ai-json-error).
  if (aiErrors.length > 0) parts.push(`AI step failed: ${aiErrors[0]}`);
  return parts.join(" · ");
}

/**
 * Owner ruling 2026-11-15: cash and cash-equivalent funds are protection and
 * flexibility. They stay in the portfolio total (so they dilute every weight)
 * and show as ONE line, never as a ranked position or a single-name warning.
 * Shared by this card and the Risk Decomposition card (RiskMetrics.tsx).
 */
export const CASH_EQUIVALENTS_SENTENCE =
  "Held as cash: available to deploy and not exposed to the market. It counts in the portfolio total, so it lowers every weight, but it is not ranked as a position.";

/** How cash enters the Herfindahl (candidate ii, owner ruling 2026-11-15).
 *  Says what it counts: only cash-equivalent funds held as positions (review
 *  2026-11-16; broker cash balances are not in the holdings universe). */
export const HHI_CASH_NOTE =
  "Cash-equivalent funds count as dilution: they are in the total every weight is measured against, but add nothing to the index.";

/** Shown in place of the Herfindahl sentence when the scope holds only cash. */
export const ALL_CASH_SENTENCE =
  "Everything in this scope is held as cash, so there is no single-name risk to measure.";

/** The two effective-position figures' labels (owner ruling 28 = B, 2026-11-16).
 *  Cash counts as dilution in the whole-portfolio figure, so it is not a count
 *  of names; the invested-only figure is. */
export const EFFECTIVE_WHOLE_LABEL = "Whole portfolio, cash-equivalent funds counted as dilution";
export const EFFECTIVE_INVESTED_LABEL = "Invested holdings only, cash-equivalent funds left out";

/** The effective-position tile's value when the scope holds only cash. */
export const ALL_CASH_EFFECTIVE_VALUE = "All cash";

/** Shown when a cash-equivalent holding is negative (a margin debit). */
export const NEGATIVE_CASH_SENTENCE =
  "This scope is borrowing; cash is negative and is not counted as dilution.";

/** The line's label (review 2026-11-16): it counts funds only. */
export const CASH_FUNDS_LABEL = "Cash-equivalent funds";

/** What the line counts. DefenseView carries the same words in
 *  DEFENSE_CASH_SCOPE_CAPTION (a server file cannot import this client one);
 *  a test pins the two equal. */
export const CASH_FUNDS_SCOPE_CAPTION =
  "Money-market and sweep funds held as positions. Cash balances at the broker are not included.";

/** The "Cash-equivalent funds" line: share of the whole book, value and fund count. */
export function CashEquivalentsLine({
  weightPct,
  marketValue,
  holdingCount,
}: {
  weightPct: number;
  marketValue: number;
  holdingCount: number;
}) {
  return (
    <div className="bg-raised/50 rounded-lg p-3 mb-4">
      <p className="text-xs text-ink">
        <span className="font-medium">{CASH_FUNDS_LABEL}</span>{" "}
        <Pct value={weightPct} digits={1} className="font-mono text-ink" /> of the portfolio
        {" · "}
        <Money value={marketValue} className="font-mono" /> in{" "}
        <Count value={holdingCount} /> {holdingCount === 1 ? "holding" : "holdings"}
      </p>
      <p className="text-xs text-ink-faint mt-1">{CASH_FUNDS_SCOPE_CAPTION}</p>
      <p className="text-xs text-ink-faint mt-1">{CASH_EQUIVALENTS_SENTENCE}</p>
    </div>
  );
}

/** Same markup as MetricCard, with slots that can hold a privacy component. */
function ConcentrationTile({
  label,
  value,
  description,
  color,
}: {
  label: string;
  value: ReactNode;
  description: ReactNode;
  color: string;
}) {
  return (
    <div className="bg-raised/50 rounded-lg p-3">
      <p className="text-xs text-ink-faint uppercase">{label}</p>
      <p className={`text-xl font-mono font-medium mt-1 ${color}`}>{value}</p>
      <p className="text-xs text-ink-faint mt-1">{description}</p>
    </div>
  );
}

/**
 * What "Show Details" opens. It always renders something: the unclassified
 * list, or a plain statement that nothing is outstanding. At full coverage
 * the toggle used to flip its own label and change nothing else.
 */
export function ClassificationDetails({ coverage }: { coverage: ClassificationCoverage }) {
  if (coverage.unclassified_securities.length === 0) {
    return (
      <p className="mt-4 text-xs text-ink-faint">
        {coverage.total > 0 ? (
          <>
            All <Count value={coverage.total} /> held securities are classified. Nothing is outstanding.
          </>
        ) : (
          "No securities are held in this scope, so there is nothing to classify."
        )}
      </p>
    );
  }
  return (
    <div className="mt-4">
      <h4 className="text-xs font-medium text-ink-faint uppercase mb-2">
        Unclassified Securities (<Count value={coverage.unclassified_securities.length} />)
      </h4>
      <p className="text-xs text-ink-faint mb-2">
        No category, geography, size or style is on record for these yet. Sector is tracked
        separately, so they can already appear in a sector row of the Breakdown.
      </p>
      <div className="max-h-60 overflow-y-auto">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b border-edge text-ink-faint">
              <th className="text-left py-1 pr-2">Symbol</th>
              <th className="text-left py-1 pr-2">Name</th>
              <th className="text-left py-1">Type</th>
            </tr>
          </thead>
          <tbody>
            {coverage.unclassified_securities.map((s) => (
              <tr key={s.id} className="border-b border-edge/30">
                <td className="py-1 pr-2 font-mono text-ink">{s.symbol}</td>
                <td className="py-1 pr-2 text-ink-faint truncate max-w-xs">{displaySecurityName(s.name)}</td>
                <td className="py-1 text-ink-faint">{s.security_type ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function ClassificationCard({ concentration, coverage }: Props) {
  const router = useRouter();
  const { toast } = useToast();
  const { isPrivate } = usePrivacy();
  const [showCoverage, setShowCoverage] = useState(false);
  const [classifyLoading, setClassifyLoading] = useState(false);
  const pctTickFormatter = usePrivateFormatter((v: number) => `${v.toFixed(0)}%`);
  const pctTooltipFormatter = usePrivateFormatter(
    (v: number | string | undefined) => `${Number(v).toFixed(1)}%`,
  );

  // Owner ruling 2026-11-15: cash is one line, never a ranked position.
  const hasCash = concentration.cash.weight_pct > 0;
  const allCash = hasCash && concentration.top_positions.length === 0;

  async function runAutoClassify() {
    setClassifyLoading(true);
    try {
      const res = await apiFetch("/api/compute/classify", { method: "POST" });
      const result = await readMutationResult<{
        classified: number;
        skipped: number;
        heldUnresolvedCount: number;
        notHeldSkippedCount: number;
        aiErrors?: string[];
      }>(res);
      if (!result.ok) {
        toast(`Classification failed: ${result.message}`, "error");
        return;
      }
      const data = result.data;
      // Guard with Array.isArray — aiErrors comes off the wire as JSON, not
      // a typed value.
      const aiErrors: string[] = Array.isArray(data.aiErrors) ? data.aiErrors : [];
      const heldLeft = wireCount(data.heldUnresolvedCount);
      if (data.classified === 0 && heldLeft === 0 && aiErrors.length === 0) {
        // Explain the no-op — "Classified 0" with no why reads as a broken button.
        // No skipped count: data.skipped is the engine's whole-table skip tally
        // (every securities row ever seen, ~1.3k), not the held universe —
        // quoting it as "held securities" contradicted the coverage card's 137.
        // Names not held now are never sent to the AI, so no click clears
        // them: they are mentioned, not reported as a failure.
        toast(classifyNoOpSummary(data.notHeldSkippedCount), "info");
      } else {
        toast(
          classifyRunSummary(
            data,
            aiErrors,
            isPrivate ? null : coverage.unclassified_securities.length,
          ),
          aiErrors.length > 0 ? "error" : heldLeft > 0 ? "info" : "success",
        );
      }
      router.refresh();
    } catch {
      toast(networkFailureMessage("run the classification"), "error");
    } finally {
      setClassifyLoading(false);
    }
  }

  return (
    <>
      <div className="bg-panel border border-edge rounded-lg p-4">
        <h3 className="text-sm font-medium text-ink mb-1">Concentration Metrics</h3>
        <p className="text-xs text-ink-dim mb-4">{PERCENT_BASIS.concentrationCaption}</p>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
          {/* HHI, its sentence and the effective-position count restate the
              book's weights, so they mask like the same figures on the Risk
              Decomposition card. */}
          <ConcentrationTile
            label="Herfindahl Index (HHI)"
            value={<PrivateText>{concentration.hhi.toFixed(4)}</PrivateText>}
            description={
              <>
                <PrivateText>
                  {allCash ? ALL_CASH_SENTENCE : interpretHHI(concentration.hhi).text}
                </PrivateText>
                {hasCash && <span className="block mt-1">{HHI_CASH_NOTE}</span>}
              </>
            }
            color={
              concentration.hhi > 0.25
                ? "text-down"
                : concentration.hhi > 0.15
                ? "text-gold"
                : "text-up"
            }
          />
          {/* Two figures (owner ruling 28 = B, 2026-11-16): the whole-portfolio
              1/HHI counts cash as dilution, so it is not a count of names;
              the invested-only figure leaves cash out. An all-cash scope has
              no position to count, so it says so instead of showing 0. */}
          <ConcentrationTile
            label="Effective Positions"
            value={
              allCash ? (
                ALL_CASH_EFFECTIVE_VALUE
              ) : (
                <Count value={Math.round(effectivePositionsFromHHI(concentration.hhi))} />
              )
            }
            description={
              allCash ? (
                "Everything in this scope is held as cash, so there are no positions to count."
              ) : (
                <>
                  <span className="block">
                    {EFFECTIVE_WHOLE_LABEL} (1/HHI, the same count as the Herfindahl sentence)
                  </span>
                  <span className="block mt-1">
                    {EFFECTIVE_INVESTED_LABEL}:{" "}
                    <Count
                      value={Math.round(effectivePositionsFromHHI(concentration.invested_hhi))}
                      className="font-mono text-ink"
                    />
                  </span>
                </>
              )
            }
            color="text-blue"
          />
          <ConcentrationTile
            label="Classification Coverage"
            value={`${coverage.coverage_pct}%`}
            description={
              <>
                <Count value={coverage.classified} /> of <Count value={coverage.total} /> securities classified (category, geography, size and style; not sector). Counted per security, not by value.
              </>
            }
            color={coverage.coverage_pct > 90 ? "text-up" : coverage.coverage_pct > 70 ? "text-gold" : "text-down"}
          />
        </div>

        {hasCash && (
          <CashEquivalentsLine
            weightPct={concentration.cash.weight_pct}
            marketValue={concentration.cash.market_value}
            holdingCount={concentration.cash.holding_count}
          />
        )}

        {concentration.negative_cash.holding_count > 0 && (
          <p className="text-xs text-ink-faint mb-4">{NEGATIVE_CASH_SENTENCE}</p>
        )}

        {concentration.top_positions.length > 0 && (
          <div>
            <h4 className="text-xs font-medium text-ink-faint uppercase mb-2">Top 10 Positions</h4>
            <ResponsiveContainer width="100%" height={Math.max(200, concentration.top_positions.length * 24)}>
              <BarChart
                data={concentration.top_positions}
                layout="vertical"
                margin={{ top: 8, left: 60, right: 20, bottom: 4 }}
              >
                <XAxis type="number" tickFormatter={pctTickFormatter} tick={{ fill: "var(--color-ink-faint)", fontSize: 11 }} />
                <YAxis type="category" dataKey="symbol" tick={{ fill: "var(--color-ink-dim)", fontSize: 11 }} width={70} interval={0} />
                <Tooltip
                  formatter={(value: number | string | undefined) => [pctTooltipFormatter(value), `Weight (${PERCENT_BASIS.concentration})`]}
                  contentStyle={{
                    backgroundColor: "var(--color-panel)",
                    border: "1px solid var(--color-edge)",
                    borderRadius: "8px",
                    color: "var(--color-ink)",
                  }}
                  itemStyle={{ color: "var(--color-ink)" }}
                />
                <Bar dataKey="weight_pct" fill="#C9A44E" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}

        {concentration.warnings.length > 0 && (
          <div className="mt-4 space-y-1">
            {concentration.warnings.slice(0, 8).map((w, i) => (
              <p key={i} className="text-xs text-gold-ink">
                {/\d/.test(w) ? <PrivateText>{w}</PrivateText> : w}
              </p>
            ))}
          </div>
        )}
      </div>

      <div className="bg-panel border border-edge rounded-lg p-4">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium text-ink">Classification</h3>
          <div className="flex items-center gap-2">
            <button
              onClick={runAutoClassify}
              disabled={classifyLoading}
              className={`px-3 py-1 text-xs bg-gold/10 ${CHIP_TONE_TEXT.gold} border border-gold/30 rounded hover:bg-gold/20 transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-ring`}
            >
              {classifyLoading ? "Classifying..." : "Auto-Classify"}
            </button>
            <button
              onClick={() => setShowCoverage(!showCoverage)}
              className="px-3 py-1 text-xs bg-panel text-ink-faint border border-edge rounded hover:text-ink-dim transition-colors"
            >
              {showCoverage ? "Hide Details" : "Show Details"}
            </button>
          </div>
        </div>

        <div className="flex flex-wrap gap-x-4 gap-y-1 mt-3">
          {coverage.by_source.map((s) => (
            <span key={s.source} className="text-xs text-ink-faint">
              <Count value={s.count} className="text-ink-dim font-mono" />{" "}
              {classificationMethodLabel(s.source)}
            </span>
          ))}
        </div>

        <p className="mt-3 text-xs text-ink-faint">{CLASSIFICATION_MEASURE_NOTE}</p>

        {showCoverage && <ClassificationDetails coverage={coverage} />}
      </div>
    </>
  );
}
