/**
 * "Fixed income or cash": a holding with no market-cap size, no growth/value
 * style and no company-business factor (ruling R1, Analysis Diagnostics
 * phase A, 2026-12-11). The ONE predicate, with its SQL twin.
 *
 * A security is fixed income or cash when:
 *   - its security type is Bond; OR
 *   - it is a cash equivalent (`isCashEquivalentSecurity`); OR
 *   - its type is ETF / Mutual Fund AND its fund category is a bond-fund
 *     category (`isBondFundCategory`) AND it is not a leveraged or inverse
 *     fund (`isLeveragedInverseFundCategory`).
 * An OPTION is fixed income or cash when its UNDERLYING is
 * (`isFixedIncomeOrCashHolding`, `fixedIncomeOrCashHoldingSql`).
 *
 * Deliberately narrower than `isFixedIncomeFund` (lib/compute/bond-duration.ts):
 * no stored-sector arm. A stored "Fixed Income" sector alone is weak evidence,
 * and there is no SQL twin of `normalizeSector`.
 *
 * SERVER module: lib/analysis/ and client files never value-import it; the
 * server sends a flag or a bucket label instead.
 *
 * The SQL twin is built from `BOND_FUND_CATEGORIES` and
 * `cashEquivalentSecuritySql`, never a second list. `normalizeFundCategory`
 * only rewrites sector synonyms into "US Sector Equity (X)" labels, none of
 * which is a bond category, so for this test it reduces to trim + lower case,
 * which the SQL side does with the same trim set as cash-equivalents.ts.
 * Parity is pinned in tests/compute/fixed-income-or-cash.test.ts.
 */

import {
  cashEquivalentSecuritySql,
  isCashEquivalentSecurity,
  normalizedSql,
} from "@/lib/compute/cash-equivalents";
import {
  BOND_FUND_CATEGORIES,
  isBondFundCategory,
  isLeveragedInverseFundCategory,
} from "@/lib/securities/normalize-fund-category";

interface SecurityIdentity {
  security_type: string | null;
  fund_category: string | null;
}

const FUND_FAMILY_TYPES: ReadonlySet<string> = new Set(["etf", "mutual fund", "mutual_fund"]);

/** JS predicate for one securities row (no option inheritance). */
export function isFixedIncomeOrCash(sec: SecurityIdentity): boolean {
  const type = (sec.security_type ?? "").trim().toLowerCase();
  if (type === "bond") return true;
  if (isCashEquivalentSecurity(sec)) return true;
  if (!FUND_FAMILY_TYPES.has(type)) return false;
  if (isLeveragedInverseFundCategory(sec.fund_category)) return false;
  return isBondFundCategory(sec.fund_category);
}

function sqlList(values: Iterable<string>): string {
  return [...values].map((v) => `'${v.replace(/'/g, "''")}'`).join(", ");
}

/**
 * SQL twin of `isFixedIncomeOrCash` for the securities row aliased `alias`.
 * A leveraged or inverse label is never in the exact-match bond set, so the
 * leveraged test is implied by the IN list; it is written out anyway so the
 * two sides read the same.
 */
export function fixedIncomeOrCashSql(alias = "s"): string {
  const type = normalizedSql(`${alias}.security_type`);
  const category = normalizedSql(`${alias}.fund_category`);
  return `(${type} = 'bond'
    OR ${cashEquivalentSecuritySql(alias)}
    OR (${type} IN (${sqlList(FUND_FAMILY_TYPES)})
        AND ${category} NOT LIKE 'leveraged/inverse%'
        AND ${category} IN (${sqlList(BOND_FUND_CATEGORIES)})))`;
}

/**
 * One holding's test with option inheritance: an option reads its
 * underlying's row (none on file: not fixed income or cash); anything else
 * reads its own. "Option" is matched the way the classification inheritance
 * (`classificationGroupSql`, lib/queries/analysis.ts) matches it, so both
 * agree on which rows are options.
 */
export function isFixedIncomeOrCashHolding(
  sec: SecurityIdentity,
  underlying: SecurityIdentity | null
): boolean {
  if ((sec.security_type ?? "").toLowerCase() === "option") {
    return underlying ? isFixedIncomeOrCash(underlying) : false;
  }
  return isFixedIncomeOrCash(sec);
}

/**
 * SQL twin of `isFixedIncomeOrCashHolding`: `alias` is the holding's
 * securities row, `underlyingAlias` the option's underlying row (the join
 * `underlyingInheritJoinSql` supplies). An unmatched underlying has NULL
 * columns and reads false.
 */
export function fixedIncomeOrCashHoldingSql(alias = "s", underlyingAlias = "s_u"): string {
  return `(CASE WHEN LOWER(${alias}.security_type) = 'option'
      THEN ${fixedIncomeOrCashSql(underlyingAlias)}
      ELSE ${fixedIncomeOrCashSql(alias)} END)`;
}
