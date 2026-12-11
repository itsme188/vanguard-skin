/**
 * Auto-refresh pipeline — orchestrates the full data sync sequence
 * after a TWS connection is established.
 *
 * Pipeline:
 *   1. syncPortfolio()         — positions + account values + live prices (15s)
 *   2. enrichSecurities()      — TWS contract details for new securities (rate-limited)
 *   3. fetchSnapshotPrices()   — current prices for ALL held securities (~2 min)
 *   4. computeDailyValuations()— recompute with fresh prices (instant)
 *   5. fetchBenchmarkPrices()  — benchmark ETFs from TWS, incremental (full only)
 *   5b. fetchBenchmarkClosesFromYahoo() — TWS-free benchmark top-off (both tiers)
 *   6. runLevelScanCycle()     — crossed levels + alerts
 *   7. runDailyBarCapture()    — daily-bar capture, started and NOT awaited (both tiers)
 *
 * Each step catches its own errors and continues — partial success is fine.
 * Uses sync-state.ts for mutex and progress tracking.
 */

import type Database from "better-sqlite3";
import {
  isSyncing,
  setSyncPhase,
  setSyncProgress,
  setSyncComplete,
  setSyncError,
  type AutoRefreshResult,
} from "./sync-state";
import { syncPortfolio } from "./positions";
import { enrichSecurities, enrichPendingOptionUnderlyings } from "./contracts";
import {
  classifyOptionSectors,
  getUnsectoredOptionUnderlyings,
  markOptionSectorsChecked,
} from "../securities/classify-option-sectors";
import { classifyFactors } from "../compute/classify-factors";
import { runSecurityClassifySync } from "../compute/classify-securities-sync";
import { applyLeverageFactors } from "../securities/apply-leverage-factors";
import { purgeExpiredOptionHoldings } from "../mutations/expired-options";
import { purgeClosedOptionHoldings } from "../mutations/closed-positions";
import { purgeMaturedBondHoldings } from "../mutations/matured-bonds";
import { reconcileClosedEquityHoldings } from "../mutations/closed-equity";
import { fetchSnapshotPrices } from "./snapshot";
import { fetchBenchmarkPrices } from "./benchmark";
import { fetchBenchmarkClosesFromYahoo } from "../benchmark/yahoo-benchmarks";
import { computeDailyValuations } from "../compute/daily-valuation";
import { runLevelScanCycle } from "../alerts/scan-cycle";
import { getPendingOptionUnderlyings } from "./option-underlyings";
import { todayET } from "../calendar/date-utils";
import { liveWriteSkipReason } from "../calendar/live-write-gate";
import { liveWriteSkipMessage } from "../ui/live-write-skip-message";
import { cashEquivalentSecurityTypeSql } from "../compute/cash-equivalents";
import { getIbApi } from "./client";
import { runDailyBarCapture } from "./daily-bar-capture";

export type RefreshLevel = "full" | "quick";

/**
 * Run the auto-refresh pipeline.
 *
 * - `full`: all 5 steps (on initial connect)
 * - `quick`: snapshot prices + valuations only (for periodic refresh)
 *
 * Returns immediately if a sync is already in progress (mutex).
 */
export async function runAutoRefresh(
  db: Database.Database,
  level: RefreshLevel = "full",
): Promise<AutoRefreshResult | null> {
  if (isSyncing()) {
    console.log("[auto-refresh] Sync already in progress, skipping");
    return null;
  }

  const startTime = Date.now();
  const errors: string[] = [];
  let positionsSynced = 0;
  let securitiesEnriched = 0;
  let pricesUpdated = 0;
  let valuationsRecomputed = false;
  let benchmarksSynced = 0;
  let alertsFired = 0;

  try {
    // ── Step 1: Sync Portfolio (full only) ──────────────────────
    if (level === "full") {
      setSyncPhase("positions");
      try {
        const result = await syncPortfolio(db, {
          onProgress: (p) => {
            setSyncProgress({
              current: p.current ?? 0,
              total: p.total ?? 0,
              label: p.message,
            });
          },
        });
        positionsSynced = result.positionsSynced;
        if (result.skippedReason === "market_closed") {
          // Closed market day: metadata only, no dated rows (2026-10-26
          // ruling). The reconciler below still compares against the last
          // trading day's live snapshot, so it finds nothing new to close.
          console.log("[auto-refresh] Positions read; market closed, no dated rows written (market_closed)");
        } else if (result.skippedReason === "after_trade_date_rollover") {
          // After 20:00 Eastern on a trading day (plan 2026-11-27 D6): new
          // fills belong to the next trade date, so nothing is dated today.
          console.log(
            "[auto-refresh] Positions read; after 20:00 Eastern, no dated rows written (after_trade_date_rollover)",
          );
        } else {
          console.log(
            `[auto-refresh] Positions synced: ${result.positionsSynced}, prices: ${result.pricesSaved}`,
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Position sync failed";
        errors.push(msg);
        console.error("[auto-refresh] Position sync error:", msg);
      }
    }

    // ── Step 1.5: Purge expired option holdings ─────────────────
    // Statement-sourced rows linger after expiry because new snapshots don't
    // delete-and-replace; sweeping here keeps briefings + rollups accurate.
    try {
      const purged = purgeExpiredOptionHoldings(db);
      if (purged > 0) {
        console.log(`[auto-refresh] Purged ${purged} expired option holdings`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Expired-option purge failed";
      errors.push(msg);
      console.error("[auto-refresh] Expired-option purge error:", msg);
    }

    // ── Step 1.6: Purge closed-but-not-expired option holdings ──
    // Sister to 1.5: handles long calls/puts that were sold via
    // SELL_TO_CLOSE (or short positions bought back) before expiry. TWS
    // auto-refresh writes only ACTIVE positions, so without this sweep a
    // closed option lingers at its last statement quantity until expiry
    // (months later) and shows up in earnings recap "Your position" blocks
    // for a position you no longer hold.
    try {
      const purged = purgeClosedOptionHoldings(db);
      if (purged > 0) {
        console.log(`[auto-refresh] Purged ${purged} closed option holdings`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Closed-option purge failed";
      errors.push(msg);
      console.error("[auto-refresh] Closed-option purge error:", msg);
    }

    // ── Step 1.7: Purge matured bond holdings ───────────────────
    // Sibling to 1.5/1.6: statement imports never zero-out matured T-bills /
    // bonds when the next snapshot drops them, so they linger in scenario
    // rate-shocks + fixed-income analytics until manually cleared.
    try {
      const purged = purgeMaturedBondHoldings(db);
      if (purged > 0) {
        console.log(`[auto-refresh] Purged ${purged} matured bond holdings`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Matured-bond purge failed";
      errors.push(msg);
      console.error("[auto-refresh] Matured-bond purge error:", msg);
    }

    // ── Step 1.8: Reconcile closed equity holdings ──────────────
    // Sibling to 1.5–1.7 but snapshot-diff (not attribute/txn) based: TWS sync
    // writes only ACTIVE positions, and equities have no expiry/maturity and an
    // often-incomplete local trade ledger, so a sold/covered stock or ETF
    // lingers at its last quantity forever. Mark any equity absent from the
    // latest holdings snapshot flat (zero-row), self-healing + guarded against
    // partial snapshots. See lib/mutations/closed-equity.ts.
    try {
      const reconciled = reconcileClosedEquityHoldings(db);
      if (reconciled > 0) {
        console.log(`[auto-refresh] Reconciled ${reconciled} closed equity holdings`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Closed-equity reconcile failed";
      errors.push(msg);
      console.error("[auto-refresh] Closed-equity reconcile error:", msg);
    }

    // ── Step 2: Enrich Securities (full only) ───────────────────
    if (level === "full") {
      // Check if any securities need enrichment before burning time
      const unenriched = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM securities s
           JOIN holdings h ON h.security_id = s.id AND h.quantity > 0
           WHERE s.ib_con_id IS NULL
             AND LOWER(COALESCE(s.security_type, '')) != 'bond'
             AND NOT ${cashEquivalentSecurityTypeSql("s")}`,
        )
        .get() as { cnt: number };
      // Not-held underlyings of held live options also need a contract id
      // before the snapshot step can price them (owner ruling 2026-10-07).
      // Counted on its own so a failure here can never skip the held rows.
      // "Pending" leaves out a symbol skipped for repeated definitive
      // failures (until its 30-day retry is due), so one that can never
      // resolve stops tripping this gate.
      let unenrichedUnderlyings = 0;
      try {
        unenrichedUnderlyings = getPendingOptionUnderlyings(db, todayET()).length;
      } catch (err) {
        console.error(
          "[auto-refresh] Option-underlying enrichment check error:",
          err instanceof Error ? err.message : err,
        );
      }
      const toEnrich = unenriched.cnt + unenrichedUnderlyings;

      if (toEnrich > 0) {
        setSyncPhase("enriching", {
          current: 0,
          total: toEnrich,
          label: `Enriching ${toEnrich} securities...`,
        });
        try {
          // A held row needs enriching: the usual run, exactly as before (the
          // pending underlyings ride along inside it). Only underlyings
          // pending: look up just those, never the wider held selection.
          const results =
            unenriched.cnt > 0 ? await enrichSecurities(db) : await enrichPendingOptionUnderlyings(db);
          securitiesEnriched = results.filter((r) => r.enriched).length;
          const enrichErrors = results.filter((r) => r.error);
          if (enrichErrors.length > 0) {
            errors.push(
              `${enrichErrors.length} enrichment errors`,
            );
          }
          console.log(
            `[auto-refresh] Enriched: ${securitiesEnriched}/${results.length}`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Enrichment failed";
          errors.push(msg);
          console.error("[auto-refresh] Enrichment error:", msg);
        }
      } else {
        console.log("[auto-refresh] All securities already enriched, skipping");
      }

      // ── Step 2.4: Leverage factors (full only) ────────────────────
      // Deterministic, no AI call, no network: derive each leveraged or
      // inverse fund's signed multiple from its own stored fields so the
      // scenario engines, the What-if and Defense can model it instead of
      // naming it as not modelled (theme T2; lib/securities/leverage-factor.ts).
      // Runs BEFORE the sector steps because it also corrects a flagged
      // fund's sector from the index its name states (QA finding #44).
      try {
        const leverage = applyLeverageFactors(db);
        if (leverage.factorsWritten > 0 || leverage.factorsCleared > 0 || leverage.sectorsRewritten > 0) {
          console.log(
            `[auto-refresh] Leverage factors: ${leverage.factorsWritten} written, ` +
              `${leverage.factorsCleared} cleared, ${leverage.sectorsRewritten} sectors corrected` +
              (leverage.unsigned.length > 0
                ? `, ${leverage.unsigned.length} flagged without a factor`
                : ""),
          );
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Leverage-factor pass failed";
        errors.push(msg);
        console.error("[auto-refresh] Leverage-factor error:", msg);
      }

      // ── Step 2.5: Sector-classify new option underlyings (full only) ──
      // New option positions on non-held underlyings arrive via the TWS sync
      // with a blank sector and would otherwise sit in the cash-deploy
      // "Unknown" bucket until someone reruns the one-off script. The SQL
      // pre-check is free; the Claude call only fires when there is work.
      try {
        if (getUnsectoredOptionUnderlyings(db).length > 0) {
          const sectorResult = await classifyOptionSectors(db);
          if (sectorResult.classified > 0 || sectorResult.errors.length > 0) {
            console.log(
              `[auto-refresh] Option-sector classify: ${sectorResult.classified} classified` +
                (sectorResult.errors.length > 0
                  ? `, ${sectorResult.errors.length} batch errors`
                  : ""),
            );
          }
        } else {
          // Checked, nothing to do: record the check (trust strip "Sectors classified").
          markOptionSectorsChecked(db);
        }
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Option-sector classify failed";
        errors.push(msg);
        console.error("[auto-refresh] Option-sector classify error:", msg);
      }

      // ── Step 2.55: Classify new held securities (full only) ───────
      // A new position arrived with no category / geography / size / style
      // and stayed "Unknown" on Analysis until someone clicked Auto-Classify.
      // Static pass first, then the AI for held names still unresolved, at
      // most once per security per Eastern day (see the sync module). Runs
      // before Step 2.6 so the factor pass sees fresh rows.
      try {
        const classifyResult = await runSecurityClassifySync(db);
        if (
          classifyResult.staticClassified > 0 ||
          classifyResult.aiClassified > 0 ||
          classifyResult.errors.length > 0
        ) {
          console.log(
            `[auto-refresh] Security classify: ${classifyResult.staticClassified} static, ` +
              `${classifyResult.aiClassified} AI` +
              (classifyResult.skippedByThrottle > 0
                ? `, ${classifyResult.skippedByThrottle} already tried today`
                : "") +
              (classifyResult.errors.length > 0
                ? `, ${classifyResult.errors.length} batch errors`
                : ""),
          );
        }
        // Batch errors are logged, not sync errors (same as Step 2.6): the
        // ids stay candidates and the next full sync retries them.
        for (const e of classifyResult.errors) console.warn(`[auto-refresh] Security classify: ${e}`);
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Security classify failed";
        errors.push(msg);
        console.error("[auto-refresh] Security classify error:", msg);
      }

      // ── Step 2.6: Factor-classify new securities (full only) ──────
      // Factor classification was manual-only (button + script) — new
      // positions silently degraded scenarios / heatmap / macro tilts until
      // the user remembered to click Classify. classifyFactors is
      // incremental by construction: it early-returns before any Claude
      // call when every held name + option underlying already has a row.
      try {
        const factorResult = await classifyFactors(db);
        if (factorResult.classified > 0 || factorResult.errors.length > 0) {
          console.log(
            `[auto-refresh] Factor classify: ${factorResult.classified} classified, ` +
              `${factorResult.skipped} defaulted` +
              (factorResult.errors.length > 0
                ? `, ${factorResult.errors.length} batch errors`
                : ""),
          );
        }
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : "Factor classify failed";
        errors.push(msg);
        console.error("[auto-refresh] Factor classify error:", msg);
      }
    }

    // ── Steps 3-5: Prices + Valuations + Benchmarks (parallel where possible) ──

    // Start benchmark fetch in parallel (independent of price fetch)
    const benchmarkPromise =
      level === "full"
        ? (async () => {
            try {
              const results = await fetchBenchmarkPrices(db, {
                incremental: true,
              });
              benchmarksSynced = results.reduce(
                (sum, r) => sum + r.barsInserted,
                0,
              );
              console.log(
                `[auto-refresh] Benchmarks: ${benchmarksSynced} bars inserted`,
              );
            } catch (err) {
              const msg =
                err instanceof Error ? err.message : "Benchmark sync failed";
              errors.push(msg);
              console.error("[auto-refresh] Benchmark error:", msg);
            }
          })()
        : Promise.resolve();

    // Step 3: Snapshot prices
    setSyncPhase("prices");
    try {
      const results = await fetchSnapshotPrices(db, {
        onProgress: (p) => {
          setSyncProgress({
            current: p.current,
            total: p.total,
            label: p.symbol,
          });
        },
      });
      pricesUpdated = results.filter((r) => r.price !== null).length;
      const priceErrors = results.filter((r) => r.error);
      if (priceErrors.length > 0) {
        errors.push(`${priceErrors.length} price fetch errors`);
      }
      // An empty reply after the live-write gate skipped the snapshot (a
      // closed day, or 20:00 Eastern or later): say why in the log.
      const finishedAt = new Date();
      const skipDate = todayET(finishedAt);
      const skipped = results.length === 0 ? liveWriteSkipReason(skipDate, finishedAt) : null;
      console.log(
        `[auto-refresh] Prices updated: ${pricesUpdated}/${results.length}` +
          (skipped ? ` (${liveWriteSkipMessage(skipped, "save", skipDate)})` : ""),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Price fetch failed";
      errors.push(msg);
      console.error("[auto-refresh] Price fetch error:", msg);
    }

    // Step 4: Recompute valuations
    setSyncPhase("valuations");
    try {
      computeDailyValuations(db);
      valuationsRecomputed = true;
      console.log("[auto-refresh] Valuations recomputed");
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Valuation recompute failed";
      errors.push(msg);
      console.error("[auto-refresh] Valuation error:", msg);
    }

    // Wait for benchmark fetch to finish
    if (level === "full") {
      setSyncPhase("benchmarks");
    }
    await benchmarkPromise;

    // ── Step 5b: Yahoo benchmark top-off (BOTH tiers, TWS-independent) ──
    // The TWS benchmark fetch above runs full-only and needs TWS connected.
    // This free Yahoo pull advances the latest benchmark closes on the quick
    // tier too, so the Momentum Pulse tile stays fresh between full refreshes
    // and over weekends (benchmark ETF closes are public market data — no
    // reason to gate them on a brokerage session). Best-effort; never blocks.
    try {
      const yahoo = await fetchBenchmarkClosesFromYahoo(db);
      const topped = yahoo.reduce((sum, r) => sum + r.inserted, 0);
      if (topped > 0) {
        benchmarksSynced += topped;
        console.log(`[auto-refresh] Yahoo benchmark top-off: ${topped} closes`);
      }
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Yahoo benchmark top-off failed";
      errors.push(msg);
      console.error("[auto-refresh] Yahoo benchmark top-off error:", msg);
    }

    // Step 6: Detect crossed levels + fire alerts (after prices + valuations
    // are fresh). The cycle (reconcile cloud-fired → detect → mac-recent-scan
    // marker → suggestions) is shared with the IBKR Web API disconnected
    // refresh — see lib/alerts/scan-cycle.ts for the sequencing rationale.
    setSyncPhase("alerts");
    try {
      const scan = await runLevelScanCycle(db, {
        cronSecret: process.env.CRON_SHARED_SECRET,
        logPrefix: "[auto-refresh]",
      });
      alertsFired = scan.fired;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Alert detection failed";
      errors.push(msg);
      console.error("[auto-refresh] Alert detection error:", msg);
    }

    // ── Step 7: Daily-bar capture (both tiers, only while connected) ──
    // Fetches true daily closes for held names, option underlyings, the
    // Gains at risk drivers and seeded tracked indexes, at most 20 per batch
    // and one batch per 25 minutes (lib/tws/daily-bar-capture.ts). Started
    // and NOT awaited, so it can never delay or fail the sync; it never adds
    // to this sync's errors and its log carries counts only.
    if (getIbApi()) {
      void runDailyBarCapture(db)
        .then((r) => {
          if (r.skippedReason) return;
          console.log(
            `[auto-refresh] Daily bars: ${r.written}/${r.attempted} captured, ${r.basisChanges} basis changes, ` +
              `${r.failed} failed, ${r.doneToday} done today`,
          );
        })
        .catch((err) => {
          console.error(
            "[auto-refresh] Daily-bar capture error:",
            err instanceof Error ? err.name : typeof err,
          );
        });
    }

    // ── Done ───────────────────────────────────────────────────
    const result: AutoRefreshResult = {
      positionsSynced,
      securitiesEnriched,
      pricesUpdated,
      valuationsRecomputed,
      benchmarksSynced,
      alertsFired,
      errors,
      durationMs: Date.now() - startTime,
    };

    setSyncComplete(result);
    console.log(
      `[auto-refresh] Complete in ${(result.durationMs / 1000).toFixed(1)}s — ` +
        `${positionsSynced} positions, ${pricesUpdated} prices, ${errors.length} errors`,
    );

    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Auto-refresh failed";
    setSyncError(msg);
    console.error("[auto-refresh] Fatal error:", msg);

    return {
      positionsSynced,
      securitiesEnriched,
      pricesUpdated,
      valuationsRecomputed,
      benchmarksSynced,
      alertsFired,
      errors: [...errors, msg],
      durationMs: Date.now() - startTime,
    };
  }
}
