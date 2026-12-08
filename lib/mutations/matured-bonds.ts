import type Database from "better-sqlite3";
import { liveOriginHoldingSql, statementSourcedHoldingSql } from "@/lib/db/holding-sources";
import { todayET } from "@/lib/calendar/date-utils";

/**
 * A holdings row is a claim "on `as_of_date`, this account held Q of X". For a
 * bond that matured AFTER the snapshot date that claim is true history, and an
 * imported statement is its audit trail, so this purge never deletes it (the
 * same rule as `purgeExpiredOptionHoldings`, 2026-11-04).
 *
 * The delete is not what keeps a matured bond out of current views: the
 * current-holdings readers filter it through `unmaturedSecuritySql`, the
 * daily valuation stops carrying it from its maturity day, and the next
 * statement's closed-position pass writes its quantity-0 row.
 *
 * Regression this fixes (2026-12-08): the unscoped purge runs after every
 * import and every sync, and it had deleted the statement rows of every
 * matured Treasury bill, so the months a bill was really held lost it from
 * holdings and its value fell into inferred cash.
 *
 * COALESCE because statementSourcedHoldingSql interpolates the column into
 * bare LIKEs: on a NULL source_key `NOT (...)` would be NULL and the row would
 * match nothing. A row with no source_key is not statement-sourced, so it
 * stays purgeable.
 */
const NOT_STATEMENT_SOURCED_SQL = `NOT ${statementSourcedHoldingSql("COALESCE(source_key, '')")}`;

export interface PurgeMaturedBondHoldingsOptions {
  accountId?: number;
  liveOnly?: boolean;
  today?: string;
}

/**
 * Delete holdings rows for bond securities whose `maturity_date` is more
 * than `graceDays` days in the past. Sibling to `purgeExpiredOptionHoldings`
 * — statement imports never zero-out positions that simply disappear from a
 * later snapshot, so matured T-bills + bonds can linger in `holdings`
 * indefinitely and surface in scenario rate-shocks / fixed-income analytics /
 * cross-account rollups.
 *
 * The 1-day default grace tolerates end-of-day maturity reporting that may
 * settle the morning after the maturity date.
 *
 * Returns the count of rows deleted.
 */
export function purgeMaturedBondHoldings(
  db: Database.Database,
  graceDays = 1,
  options?: PurgeMaturedBondHoldingsOptions,
): number {
  if (!options) {
    const result = db
      .prepare(
        `DELETE FROM holdings
         WHERE security_id IN (
           SELECT id FROM securities
           WHERE LOWER(security_type) = 'bond'
             AND maturity_date IS NOT NULL
             AND date(maturity_date) < date(?, ?)
         )
           AND ${NOT_STATEMENT_SOURCED_SQL}`,
      )
      // The grace day counts from the Eastern day, bound: SQLite's
      // date('now') is the UTC day, which after 20:00 Eastern is already
      // tomorrow and shortened the one-day grace to none.
      .run(todayET(), `-${graceDays} day`);
    return result.changes;
  }

  const predicates = [
    `security_id IN (
       SELECT id FROM securities
       WHERE LOWER(security_type) = 'bond'
         AND maturity_date IS NOT NULL
         AND date(maturity_date) < date(@today, @grace)
     )`,
    NOT_STATEMENT_SOURCED_SQL,
  ];
  if (options.accountId != null) predicates.push("account_id = @accountId");
  if (options.liveOnly) predicates.push(liveOriginHoldingSql("holdings"));

  const result = db
    .prepare(
      `DELETE FROM holdings
       WHERE ${predicates.join(" AND ")}`,
    )
    .run({
      accountId: options.accountId,
      grace: `-${graceDays} day`,
      today: options.today ?? todayET(),
    });
  return result.changes;
}
