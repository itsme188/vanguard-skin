import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * latestHoldingsPredicate reads the Eastern today when no as-of date is given
 * (a bond past its maturity date is not a holding, 2026-12-08). A call made at
 * module load (a top-level `const X = latestHoldingsPredicate(...)`, or a
 * template constant that embeds one) freezes that day at server start, and the
 * packaged app runs for days. Every call must sit inside a function.
 *
 * Heuristic, line based: for each call outside a comment, the nearest
 * preceding top-level declaration must be a function (a `function`
 * declaration, or a `const` whose initializer is an arrow function or a
 * function expression).
 */

const ROOTS = ["lib", "app"];
const SELF = path.join("lib", "queries", "latest-holdings.ts");
const TOP_LEVEL_DECL = /^(export\s+)?(default\s+)?(async\s+)?(const|let|var|function|class)\b/;

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "node_modules" || name.startsWith(".")) continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Line numbers (1-based) of calls whose enclosing top-level declaration is not a function. */
function moduleLevelCallLines(lines: string[]): number[] {
  const hits: number[] = [];
  lines.forEach((line, i) => {
    const t = line.trim();
    if (!line.includes("latestHoldingsPredicate(")) return;
    if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*") || t.startsWith("import ")) return;
    for (let j = i; j >= 0; j--) {
      if (!TOP_LEVEL_DECL.test(lines[j])) continue;
      const decl = lines[j];
      const isFunction =
        /\bfunction\b/.test(decl) || /=>/.test(decl) || /=\s*(async\s*)?\(/.test(decl) || /\bclass\b/.test(decl);
      if (!isFunction) hits.push(i + 1);
      return;
    }
  });
  return hits;
}

describe("latestHoldingsPredicate is built per call, never at module load", () => {
  it("has no module-level call under lib/ or app/", () => {
    const files = ROOTS.flatMap((r) => walk(r, [])).filter((f) => f !== SELF);
    const hits = files.flatMap((f) =>
      moduleLevelCallLines(readFileSync(f, "utf8").split("\n")).map((n) => `${f}:${n}`),
    );
    expect(hits).toEqual([]);
  });

  it("the scan catches a module-level constant and passes calls inside functions", () => {
    const lines = [
      'import { latestHoldingsPredicate } from "@/lib/queries/latest-holdings";',
      "export const BOOK = latestHoldingsPredicate({ includeShorts: true });",
      "export function ok() {",
      "  return latestHoldingsPredicate();",
      "}",
      "const cte = () => `",
      "  ${latestHoldingsPredicate()}",
      "`;",
      "const FROZEN = `",
      "  WHERE ${latestHoldingsPredicate()}",
      "`;",
    ];
    expect(moduleLevelCallLines(lines)).toEqual([2, 10]);
  });
});
