import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  FactorExposureSummaryRow,
  FactorTopTierName,
} from "@/lib/analysis/factor-summary-types";

// Rendered output of the factor page's top-tier panel (Task 4). No DOM
// harness: renderToStaticMarkup with the privacy hook mocked by a switch
// (precedent: tests/dashboard/classification-card-b10.test.tsx).
// Invented tickers and round invented figures only.
const privacy = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/privacy/context", () => ({
  usePrivacy: () => ({ isPrivate: privacy.on, setPrivate: () => {}, toggle: () => {} }),
  PrivacyProvider: ({ children }: { children: React.ReactNode }) => children,
}));

import { FactorTopTierPanel } from "@/app/dashboard/components/analysis/FactorTopTierPanel";
import {
  BASE_UNUSABLE_TEXT,
  FUND_IN_FULL_CAPTION,
  HEDGE_DEFINITION,
  NOT_PROTECTION_TEXT,
} from "@/lib/analysis/factor-tile-view";

const MASK = "•••";

function row(over: Partial<FactorExposureSummaryRow> = {}): FactorExposureSummaryRow {
  return {
    factor: "ai_exposure",
    topLongPct: 30,
    topOffsetPct: -10,
    topNetPct: 20,
    topGrossPct: 40,
    topTierLevels: ["High", "Very High"],
    topNames: [],
    topNetZeroCount: 0,
    topUnmodelledCount: 0,
    notRatedGrossPct: null,
    levels: [],
    ...over,
  };
}

function nm(
  symbol: string,
  netPct: number,
  group: FactorTopTierName["group"] = "single",
  legs: FactorTopTierName["legs"] = [],
): FactorTopTierName {
  return { securityId: symbol.charCodeAt(0), symbol, group, netPct, legs };
}

const NAMES: FactorTopTierName[] = [
  nm("AAA", 20, "single", [
    { securityId: 101, label: "shares", netPct: 25, estimate: null },
    { securityId: 102, label: "AAA 260116P100", netPct: -5, estimate: "default-volatility" },
  ]),
  nm("BBB", 10),
  nm("FND", -10, "fund", [
    { securityId: 103, label: "FND 260116P50", netPct: -10, estimate: "no-underlying-price" },
  ]),
];

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(node);
}

describe("FactorTopTierPanel render", () => {
  beforeEach(() => {
    privacy.on = false;
  });

  it("row null: the load-failure empty section, nothing else", () => {
    const html = render(<FactorTopTierPanel row={null} label="AI Exposure" baseUsable />);
    expect(html).toContain("Top-tier exposure could not be loaded.");
    expect(html).not.toContain("Hedges &amp; shorts");
  });

  it("ok: title, four figures, two lists in group order, legs and estimates", () => {
    const html = render(
      <FactorTopTierPanel row={row({ topNames: NAMES })} label="AI Exposure" baseUsable />,
    );
    expect(html).toContain("AI Exposure: Very High and High");
    for (const l of [">Net<", ">Gross<", ">Long<", ">Hedges &amp; shorts<"]) {
      expect(html).toContain(l);
    }
    expect(html).toContain("20.0%");
    expect(html).toContain("40.0%");
    expect(html).toContain("30.0%");
    expect(html).toContain("−10.0%");
    // Long list: Single securities, AAA before BBB (net descending).
    const longAt = html.indexOf("Single securities");
    expect(longAt).toBeGreaterThan(-1);
    expect(html.indexOf("/dashboard/security/65")).toBeLessThan(html.indexOf("/dashboard/security/66"));
    // Hedge list: the fund group, linked.
    expect(html).toContain("Funds (ETFs and mutual funds)");
    expect(html).toContain('href="/dashboard/security/70"');
    // Legs and estimate reasons.
    expect(html).toContain("AAA 260116P100");
    expect(html).toContain('title="delta from an assumed volatility"');
    expect(html).toContain('title="no underlying price: valued by market value"');
    expect(html).toContain("includes an estimate");
    // Captions.
    for (const c of [HEDGE_DEFINITION, FUND_IN_FULL_CAPTION, NOT_PROTECTION_TEXT]) {
      expect(html).toContain(c.replace(/&/g, "&amp;").replace(/'/g, "&#x27;"));
    }
  });

  it("count lines show only when above zero, through Count", () => {
    const none = render(
      <FactorTopTierPanel row={row({ topNames: NAMES })} label="AI Exposure" baseUsable />,
    );
    expect(none).not.toContain("names net to zero");
    expect(none).not.toContain("could not be measured");
    const html = render(
      <FactorTopTierPanel
        row={row({ topNames: NAMES, topNetZeroCount: 3, topUnmodelledCount: 2 })}
        label="AI Exposure"
        baseUsable
      />,
    );
    expect(html).toContain("3</span> names net to zero");
    expect(html).toContain(
      "2</span> positions rated in this tier could not be measured and are left out.",
    );
  });

  it("base unusable: the base sentence, no figures and no lists", () => {
    const html = render(
      <FactorTopTierPanel row={row({ topNames: NAMES })} label="AI Exposure" baseUsable={false} />,
    );
    expect(html).toContain("Exposure shares are not shown");
    expect(BASE_UNUSABLE_TEXT.startsWith("Exposure shares are not shown")).toBe(true);
    expect(html).not.toContain("/dashboard/security/");
  });

  it("empty tier names the tier", () => {
    const html = render(
      <FactorTopTierPanel
        row={row({ topNames: [], topTierLevels: ["High"], topNetPct: 0, topGrossPct: 0 })}
        label="AI Exposure"
        baseUsable
      />,
    );
    expect(html).toContain("No positions rated High in this scope.");
    expect(html).not.toContain("names net to zero");
  });

  it("empty because every name nets to zero: count through Count, masked under privacy", () => {
    const r = row({ topNames: [], topNetZeroCount: 2, topTierLevels: ["High"], topNetPct: 0, topGrossPct: 0 });
    const html = render(<FactorTopTierPanel row={r} label="AI Exposure" baseUsable />);
    expect(html).toContain("Every name rated High in this scope nets to zero.");
    expect(html).not.toContain("No positions");
    expect(html).toContain("2</span> names net to zero");
    privacy.on = true;
    const masked = render(<FactorTopTierPanel row={r} label="AI Exposure" baseUsable />);
    expect(masked).toContain(`${MASK}</span> names net to zero`);
    expect(masked).not.toContain("2 names");
  });

  it("unmeasured: the count goes through Count and is masked", () => {
    const row1 = row({ topNames: [], topUnmodelledCount: 2, topTierLevels: ["High"] });
    const html = render(<FactorTopTierPanel row={row1} label="AI Exposure" baseUsable />);
    expect(html).toContain(
      "2</span> positions rated in this tier could not be measured and are left out.",
    );
    expect(html).not.toContain("null");
    privacy.on = true;
    const masked = render(<FactorTopTierPanel row={row1} label="AI Exposure" baseUsable />);
    expect(masked).toContain(`${MASK}</span> positions rated in this tier`);
    expect(masked).not.toContain("2 positions");
  });

  it("privacy on masks every figure and keeps the links", () => {
    privacy.on = true;
    const html = render(
      <FactorTopTierPanel
        row={row({ topNames: NAMES, topNetZeroCount: 3 })}
        label="AI Exposure"
        baseUsable
      />,
    );
    expect(html).not.toMatch(/\d+\.\d%/);
    expect(html).toContain(MASK);
    expect(html).toContain("/dashboard/security/65");
    expect(html).not.toContain("3</span> names");
  });
});
