"use client";

import { CHIP_TONE_CLASSES } from "@/app/dashboard/components/Chip";
import { readMutationResult, networkFailureMessage } from "@/lib/ui/mutation-result";
import { useState, useEffect, useCallback, useRef } from "react";
import type { TwsStatus as TwsStatusType } from "@/lib/tws/types";
import type { SyncState } from "@/lib/tws/sync-state";
import { useStreamingQuotes } from "@/lib/hooks/useStreamingQuotes";
import { useAutoRefresh } from "@/lib/hooks/useAutoRefresh";
import { isLiveWriteSkipReason, liveWriteSkipMessage } from "@/lib/ui/live-write-skip-message";
import { Money } from "@/lib/privacy/components";
import apiFetch from "@/lib/http/apiFetch";

const STATE_CONFIG = {
  disconnected: { color: "bg-ink-faint", label: "TWS Disconnected" },
  connecting: { color: "bg-gold animate-pulse", label: "Connecting..." },
  connected: { color: "bg-up", label: "TWS Connected" },
  error: { color: "bg-down", label: "TWS Error" },
} as const;

const PHASE_LABELS: Record<string, string> = {
  positions: "Syncing positions",
  enriching: "Enriching securities",
  prices: "Refreshing prices",
  valuations: "Recomputing valuations",
  benchmarks: "Syncing benchmarks",
};

function formatTimeSince(isoDate: string): string {
  const diffMs = Date.now() - new Date(isoDate).getTime();
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

export function TwsStatus() {
  const [status, setStatus] = useState<TwsStatusType | null>(null);
  const [syncState, setSyncState] = useState<SyncState | null>(null);
  const [showPanel, setShowPanel] = useState(false);
  const streaming = useStreamingQuotes(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // Escape and an outside pointerdown dismiss the panel, like the Settings
  // modal and NotesAmbient (qa: header-tws-popover--ignores-escape-...).
  useEffect(() => {
    if (!showPanel) return;
    function onPointerDown(e: PointerEvent) {
      if (!wrapperRef.current?.contains(e.target as Node)) setShowPanel(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setShowPanel(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [showPanel]);

  const fetchStatus = useCallback(async () => {
    try {
      const [statusRes, syncRes] = await Promise.all([
        fetch("/api/tws/status"),
        fetch("/api/tws/sync-status"),
      ]);
      const statusJson = await statusRes.json();
      const syncJson = await syncRes.json();
      if (statusJson.success) setStatus(statusJson.data);
      if (syncJson.success) setSyncState(syncJson.data);
    } catch {
      // API not reachable — leave status as-is
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    // Poll faster (3s) when syncing, normal (30s) when idle
    const intervalMs = syncState?.status === "syncing" ? 3_000 : 30_000;
    const interval = setInterval(fetchStatus, intervalMs);
    return () => clearInterval(interval);
  }, [fetchStatus, syncState?.status]);

  // Background refresh: trigger quick refresh every 30 min when connected + idle
  useAutoRefresh({
    twsConnected: status?.state === "connected",
    syncState,
    intervalMinutes: 30,
  });

  if (!status) return null;

  const config = STATE_CONFIG[status.state];
  const quoteCount = streaming.quotes.size;
  const isSyncing = syncState?.status === "syncing";

  return (
    <div className="relative" ref={wrapperRef}>
      <button
        onClick={() => setShowPanel(!showPanel)}
        className="flex items-center gap-1.5 text-[11px] text-ink-faint font-mono hover:text-ink-dim transition-colors md:max-lg:whitespace-nowrap"
      >
        <span className={`w-1.5 h-1.5 rounded-full ${isSyncing ? "bg-blue animate-pulse" : config.color}`} />
        {isSyncing ? (
          <span className="text-blue">
            {syncState.currentPhase
              ? PHASE_LABELS[syncState.currentPhase] ?? syncState.currentPhase
              : "Syncing"}
            {syncState.phaseProgress && syncState.phaseProgress.total > 0
              ? ` (${syncState.phaseProgress.current}/${syncState.phaseProgress.total})`
              : "..."}
          </span>
        ) : (
          <>
            {config.label}
            {syncState?.lastSyncAt && status.state === "connected" && (
              // Finding #14: the "· synced Xh ago" suffix is the low-value
              // half of this pill (state dot + label already say "connected");
              // hiding it in the iPad-portrait band keeps the primary state
              // visible on one line without wrapping the pill to 2 lines.
              <span className="text-ink-faint md:max-lg:hidden">
                · synced {formatTimeSince(syncState.lastSyncAt)}
              </span>
            )}
            {/* Disconnected-path visibility (R1b): the IBKR Web API fallback
                refreshed prices while TWS is down — say so instead of looking
                like nothing ever syncs away from home. */}
            {syncState?.lastSyncAt &&
              (syncState.lastSyncVia === "ibkr-webapi" || syncState.lastSyncVia === "plaid") &&
              status.state !== "connected" && (
                // Finding #14 (in-band only, same rationale as above).
                <span className="text-ink-faint md:max-lg:hidden">
                  · {syncState.lastSyncVia === "plaid" ? "Plaid" : "Web API"} synced{" "}
                  {formatTimeSince(syncState.lastSyncAt)}
                </span>
              )}
          </>
        )}
        {streaming.isStreaming && (
          <span className="flex items-center gap-1 text-blue">
            <span className="w-1 h-1 rounded-full bg-blue animate-pulse" />
            {quoteCount > 0 ? `${quoteCount} live` : "streaming"}
          </span>
        )}
      </button>

      {showPanel && (
        <TwsPanel
          status={status}
          syncState={syncState}
          onClose={() => setShowPanel(false)}
          onStatusChange={(s) => setStatus(s)}
          streaming={streaming}
        />
      )}
    </div>
  );
}

type FetchMode = "snapshot" | "historical";

interface PriceProgress {
  current: number;
  total: number;
  symbol: string;
  status: string;
  waitingSeconds?: number;
  completed: number;
  errors: number;
  mode: FetchMode;
}

function TwsPanel({
  status,
  syncState,
  onClose,
  onStatusChange,
  streaming,
}: {
  status: TwsStatusType;
  syncState: SyncState | null;
  onClose: () => void;
  onStatusChange: (s: TwsStatusType) => void;
  streaming: ReturnType<typeof useStreamingQuotes>;
}) {
  const [host, setHost] = useState(status.host);
  const [port, setPort] = useState(String(status.port));
  const [clientId, setClientId] = useState(String(status.clientId));
  const [loading, setLoading] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [resultBalances, setResultBalances] = useState<{
    netLiquidation: number | null;
    cashBalance: number | null;
  } | null>(null);
  const [priceProgress, setPriceProgress] = useState<PriceProgress | null>(
    null,
  );
  const [syncStatus, setSyncStatus] = useState<string | null>(null);

  async function handleConnect() {
    setLoading("connect");
    setResult(null);
    setResultBalances(null);
    try {
      const res = await apiFetch("/api/tws/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host,
          port: Number(port),
          clientId: Number(clientId),
        }),
      });
      const r = await readMutationResult<{ data: { state?: string; error?: string } & Record<string, unknown> }>(res);
      if (r.ok) {
        const json = r.data;
        onStatusChange(json.data as never);
        if (json.data.state === "connected") {
          setResult("Connected successfully");
        } else if (json.data.error) {
          setResult(`Error: ${json.data.error}`);
        }
      } else {
        setResult(`Error: couldn't connect to TWS. ${r.message}`);
      }
    } catch {
      setResult(`Error: ${networkFailureMessage("connect to TWS")}`);
    } finally {
      setLoading(null);
    }
  }

  async function handleDisconnect() {
    setLoading("disconnect");
    setResult(null);
    setResultBalances(null);
    try {
      const res = await apiFetch("/api/tws/disconnect", { method: "POST" });
      const r = await readMutationResult<{ data: never }>(res);
      if (r.ok) {
        onStatusChange(r.data.data);
        setResult("Disconnected");
      } else {
        setResult(`Error: couldn't disconnect from TWS. ${r.message}`);
      }
    } catch {
      setResult(`Error: ${networkFailureMessage("disconnect from TWS")}`);
    } finally {
      setLoading(null);
    }
  }

  async function handleFetchPrices(mode: FetchMode) {
    setLoading(mode === "snapshot" ? "snapshot" : "historical");
    setResult(null);
    setResultBalances(null);
    setPriceProgress(null);
    let completed = 0;
    let errors = 0;

    try {
      const res = await apiFetch("/api/tws/prices", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });

      if (!res.ok) {
        const failed = await readMutationResult(res);
        setResult(`Error: ${failed.ok ? "the server returned an unexpected reply." : failed.message}`);
        setLoading(null);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        setResult("Error: No response stream");
        setLoading(null);
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);
          if (data === "[DONE]") break;

          try {
            const parsed = JSON.parse(data);

            if (parsed.progress) {
              const p = parsed.progress;
              if (p.status === "done" || p.status === "skipped") completed++;
              if (p.status === "error") errors++;
              setPriceProgress({
                current: p.current,
                total: p.total,
                symbol: p.symbol,
                status: p.status,
                waitingSeconds: p.waitingSeconds,
                completed,
                errors,
                mode,
              });
            }

            if (parsed.complete) {
              const d = parsed.data;
              if (d.mode === "snapshot" && typeof d.skipMessage === "string") {
                setResult(d.skipMessage);
              } else if (d.mode === "snapshot") {
                const parts = [`Updated ${d.pricesUpdated} of ${d.securities} prices`];
                if (d.errors > 0) parts.push(`${d.errors} errors`);
                if (d.valuationsRecomputed) parts.push("valuations recomputed");
                setResult(parts.join(" · "));
              } else {
                const parts = [`${d.totalPricesInserted} prices inserted for ${d.securities} securities`];
                if (d.errors > 0) parts.push(`${d.errors} errors`);
                if (d.valuationsRecomputed) parts.push("valuations recomputed");
                setResult(parts.join(" · "));
              }
            }

            if (parsed.error) {
              setResult(`Error: ${parsed.error}`);
            }
          } catch {
            /* skip malformed lines */
          }
        }
      }
    } catch {
      setResult(`Error: ${networkFailureMessage("fetch prices")}`);
    } finally {
      setLoading(null);
      setPriceProgress(null);
    }
  }

  async function handleEnrich() {
    setLoading("enrich");
    setResult(null);
    setResultBalances(null);
    try {
      const res = await apiFetch("/api/tws/enrich", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      const r = await readMutationResult<{ data: { enriched: number; securities: number; errors: number } }>(res);
      if (r.ok) {
        const d = r.data.data;
        setResult(
          `Enriched ${d.enriched} of ${d.securities} securities, ${d.errors} errors`,
        );
      } else {
        setResult(`Error: couldn't enrich securities. ${r.message}`);
      }
    } catch {
      setResult(`Error: ${networkFailureMessage("enrich securities")}`);
    } finally {
      setLoading(null);
    }
  }

  async function handleSyncPortfolio() {
    setLoading("sync");
    setResult(null);
    setResultBalances(null);
    setSyncStatus("Connecting...");

    try {
      const res = await apiFetch("/api/tws/positions", { method: "POST" });

      if (!res.ok) {
        const failed = await readMutationResult(res);
        setResult(`Error: ${failed.ok ? "the server returned an unexpected reply." : failed.message}`);
        setLoading(null);
        setSyncStatus(null);
        return;
      }

      const reader = res.body?.getReader();
      if (!reader) {
        setResult("Error: No response stream");
        setLoading(null);
        setSyncStatus(null);
        return;
      }

      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue;
          const data = line.slice(6);
          if (data === "[DONE]") break;

          try {
            const parsed = JSON.parse(data);

            if (parsed.progress) {
              const p = parsed.progress;
              setSyncStatus(p.message);
            }

            if (parsed.complete) {
              const d = parsed.data;
              const parts = isLiveWriteSkipReason(d.skippedReason)
                ? [liveWriteSkipMessage(d.skippedReason, "sync", "")]
                : [`Synced ${d.positionsSynced} positions`];
              if (d.pricesSaved > 0) {
                parts.push(`${d.pricesSaved} prices`);
              }
              setResult(parts.join(" · "));
              if (d.netLiquidation != null || d.cashBalance != null) {
                setResultBalances({
                  netLiquidation: d.netLiquidation ?? null,
                  cashBalance: d.cashBalance ?? null,
                });
              }
            }

            if (parsed.error) {
              setResult(`Error: ${parsed.error}`);
            }
          } catch {
            /* skip malformed lines */
          }
        }
      }
    } catch {
      setResult(`Error: ${networkFailureMessage("sync the portfolio")}`);
    } finally {
      setLoading(null);
      setSyncStatus(null);
    }
  }

  const isConnected = status.state === "connected";
  const isFetching = loading === "snapshot" || loading === "historical" || loading === "sync";

  // Button labels
  const snapshotLabel =
    loading === "snapshot"
      ? priceProgress
        ? `${priceProgress.completed + priceProgress.errors} / ${priceProgress.total}`
        : "Starting..."
      : "Quick Refresh";

  const historicalLabel =
    loading === "historical"
      ? priceProgress
        ? `${priceProgress.completed + priceProgress.errors} / ${priceProgress.total}`
        : "Starting..."
      : "Full History";

  return (
    <>
      {/* Backdrop */}
      <div className="fixed inset-0 z-40" onClick={onClose} />

      {/* Panel */}
      <div
        className="absolute right-0 top-full mt-2 z-50 w-80 rounded-xl border border-edge bg-panel shadow-xl p-4 space-y-4"
        style={{ backgroundColor: "var(--panel)" }}
      >
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-medium text-ink">TWS Connection</h3>
          <button
            onClick={onClose}
            className="text-ink-faint hover:text-ink text-xs"
          >
            Close
          </button>
        </div>

        {/* Connection settings */}
        <div className="space-y-2">
          <div className="flex gap-2">
            <label className="flex-1">
              <span className="text-[10px] text-ink-faint uppercase tracking-wider">
                Host
              </span>
              <input
                type="text"
                value={host}
                onChange={(e) => setHost(e.target.value)}
                className="w-full mt-0.5 px-2 py-1 text-xs font-mono bg-raised border border-edge rounded text-ink"
                disabled={isConnected}
              />
            </label>
            <label className="w-20">
              <span className="text-[10px] text-ink-faint uppercase tracking-wider">
                Port
              </span>
              <input
                type="number"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full mt-0.5 px-2 py-1 text-xs font-mono bg-raised border border-edge rounded text-ink"
                disabled={isConnected}
              />
            </label>
            <label className="w-14">
              <span className="text-[10px] text-ink-faint uppercase tracking-wider">
                ID
              </span>
              <input
                type="number"
                value={clientId}
                onChange={(e) => setClientId(e.target.value)}
                className="w-full mt-0.5 px-2 py-1 text-xs font-mono bg-raised border border-edge rounded text-ink"
                disabled={isConnected}
              />
            </label>
          </div>

          <div className="flex gap-2">
            {!isConnected ? (
              <button
                onClick={handleConnect}
                disabled={loading !== null}
                className={`flex-1 px-3 py-1.5 text-xs font-medium rounded-lg ${CHIP_TONE_CLASSES.up} hover:bg-up/30 disabled:opacity-50 transition-colors`}
              >
                {loading === "connect" ? "Connecting..." : "Connect"}
              </button>
            ) : (
              <button
                onClick={handleDisconnect}
                disabled={loading !== null}
                className={`flex-1 px-3 py-1.5 text-xs font-medium rounded-lg ${CHIP_TONE_CLASSES.down} hover:bg-down/30 disabled:opacity-50 transition-colors`}
              >
                {loading === "disconnect" ? "Disconnecting..." : "Disconnect"}
              </button>
            )}
          </div>
        </div>

        {/* Auto-refresh status */}
        {isConnected && syncState && (
          <div className="space-y-2 pt-2 border-t border-edge">
            <p className="text-[10px] text-ink-faint uppercase tracking-wider">
              Auto-Refresh
            </p>

            {syncState.status === "syncing" && syncState.currentPhase && (
              <div className="space-y-1.5">
                <div className="w-full h-1 rounded-full bg-raised overflow-hidden">
                  <div
                    className="h-full bg-blue rounded-full transition-[width] duration-300"
                    style={{
                      width: syncState.phaseProgress && syncState.phaseProgress.total > 0
                        ? `${(syncState.phaseProgress.current / syncState.phaseProgress.total) * 100}%`
                        : "30%",
                    }}
                  />
                </div>
                <p className="text-[10px] text-blue font-mono">
                  {PHASE_LABELS[syncState.currentPhase] ?? syncState.currentPhase}
                  {syncState.phaseProgress?.label ? ` — ${syncState.phaseProgress.label}` : "..."}
                </p>
              </div>
            )}

            {syncState.status === "error" && syncState.error && (
              <p className="text-[10px] text-down font-mono">
                Sync error: {syncState.error}
              </p>
            )}

            {syncState.status === "idle" && syncState.lastSyncResult && (
              <p className="text-[10px] text-ink-dim font-mono">
                Last sync: {syncState.lastSyncResult.pricesUpdated} prices
                {syncState.lastSyncResult.errors.length > 0
                  ? ` · ${syncState.lastSyncResult.errors.length} errors`
                  : ""}
                {" · "}
                {(syncState.lastSyncResult.durationMs / 1000).toFixed(0)}s
                {syncState.lastSyncVia === "ibkr-webapi"
                  ? " · via IBKR Web API (TWS offline)"
                  : syncState.lastSyncVia === "plaid"
                    ? " · via Plaid (Vanguard)"
                    : ""}
              </p>
            )}

            <button
              onClick={async () => {
                try {
                  const res = await apiFetch("/api/tws/auto-refresh", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ level: "full" }),
                  });
                  const r = await readMutationResult(res);
                  // Progress and the final outcome come from sync-status polling;
                  // only a refusal to start needs saying here.
                  if (!r.ok) setResult(`Error: couldn't start the full sync. ${r.message}`);
                } catch {
                  setResult(`Error: ${networkFailureMessage("start the full sync")}`);
                }
              }}
              disabled={syncState.status === "syncing" || loading !== null}
              className="w-full px-3 py-1.5 text-xs font-medium rounded-lg bg-blue/20 text-blue hover:brightness-95 disabled:opacity-50 transition-colors"
              title="Run full sync: positions → enrich → prices → valuations → benchmarks"
            >
              {syncState.status === "syncing" ? "Syncing..." : "Re-sync All"}
            </button>
          </div>
        )}

        {/* Connected actions */}
        {isConnected && (
          <div className="space-y-2 pt-2 border-t border-edge">
            <p className="text-[10px] text-ink-faint uppercase tracking-wider">
              Prices
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => handleFetchPrices("snapshot")}
                disabled={loading !== null}
                className="flex-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-blue/20 text-blue hover:brightness-95 disabled:opacity-50 transition-colors"
                title="Get current prices via market data snapshots (~2 min)"
              >
                {snapshotLabel}
              </button>
              <button
                onClick={() => handleFetchPrices("historical")}
                disabled={loading !== null}
                className="flex-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-ink-faint/10 text-ink-dim hover:bg-ink-faint/20 disabled:opacity-50 transition-colors"
                title="Fetch daily bar history (incremental, for charts)"
              >
                {historicalLabel}
              </button>
            </div>
            {!isFetching && (
              <p className="text-[9px] text-ink-faint">
                Quick Refresh: ~2 min · Full History: incremental
              </p>
            )}

            {/* Streaming controls */}
            <div className="flex gap-2 pt-1">
              {!streaming.isStreaming ? (
                <button
                  onClick={streaming.start}
                  disabled={loading !== null}
                  className="flex-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-blue/20 text-blue hover:brightness-95 disabled:opacity-50 transition-colors"
                  title="Stream live delayed quotes for all holdings"
                >
                  Stream Live
                </button>
              ) : (
                <>
                  <button
                    onClick={streaming.stop}
                    className={`flex-1 px-3 py-1.5 text-xs font-medium rounded-lg ${CHIP_TONE_CLASSES.down} hover:bg-down/30 transition-colors`}
                  >
                    Stop Stream
                  </button>
                  <button
                    onClick={async () => {
                      const saved = await streaming.saveSnapshot();
                      if (!saved.ok) {
                        setResult(`Error: ${saved.message}`);
                      } else if (saved.skippedReason) {
                        setResult(liveWriteSkipMessage(saved.skippedReason, "save", ""));
                      } else if (saved.pricesSaved === 0) {
                        setResult("No streaming prices to save yet");
                      } else {
                        setResult(`Saved ${saved.pricesSaved} prices to database`);
                      }
                    }}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg ${CHIP_TONE_CLASSES.gold} hover:bg-gold/30 transition-colors`}
                    title="Save current streaming prices to database"
                  >
                    Save
                  </button>
                </>
              )}
            </div>
            {streaming.isStreaming && streaming.quotes.size > 0 && (
              <p className="text-[9px] text-ink-faint">
                <span className="w-1 h-1 rounded-full bg-blue inline-block animate-pulse mr-1" />
                Streaming {streaming.quotes.size} quotes (delayed)
              </p>
            )}

            <p className="text-[10px] text-ink-faint uppercase tracking-wider pt-1">
              Portfolio
            </p>
            <button
              onClick={handleSyncPortfolio}
              disabled={loading !== null}
              className={`w-full px-3 py-1.5 text-xs font-medium rounded-lg ${CHIP_TONE_CLASSES.up} hover:bg-up/30 disabled:opacity-50 transition-colors`}
              title="Fetch live positions and account value from TWS"
            >
              {loading === "sync" ? (syncStatus ?? "Syncing...") : "Sync Portfolio"}
            </button>

            <p className="text-[10px] text-ink-faint uppercase tracking-wider pt-1">
              Other
            </p>
            <div className="flex gap-2">
              <button
                onClick={handleEnrich}
                disabled={loading !== null}
                className={`flex-1 px-3 py-1.5 text-xs font-medium rounded-lg ${CHIP_TONE_CLASSES.gold} hover:bg-gold/30 disabled:opacity-50 transition-colors`}
              >
                {loading === "enrich" ? "Enriching..." : "Enrich Securities"}
              </button>
            </div>

            {/* Price fetch progress */}
            {priceProgress && (
              <div className="space-y-1.5">
                {/* Progress bar */}
                <div className="w-full h-1 rounded-full bg-raised overflow-hidden">
                  <div
                    className="h-full bg-blue rounded-full transition-[width] duration-300"
                    style={{
                      width: `${((priceProgress.completed + priceProgress.errors) / priceProgress.total) * 100}%`,
                    }}
                  />
                </div>
                {/* Status text */}
                <p className="text-[10px] text-ink-dim font-mono">
                  {priceProgress.status === "rate_limited"
                    ? `Rate limited — resuming in ~${Math.ceil((priceProgress.waitingSeconds ?? 0) / 60)} min`
                    : priceProgress.status === "fetching"
                      ? `${priceProgress.mode === "snapshot" ? "Snapshot" : "Fetching"} ${priceProgress.symbol}...`
                      : priceProgress.status === "skipped"
                        ? `${priceProgress.symbol} up to date — ${priceProgress.completed} done / ${priceProgress.total} total`
                        : `${priceProgress.completed} done${priceProgress.errors > 0 ? `, ${priceProgress.errors} errors` : ""} / ${priceProgress.total} total`}
                </p>
              </div>
            )}
          </div>
        )}

        {/* Status info */}
        {status.connectedAt && (
          <p className="text-[10px] text-ink-faint">
            Connected since {status.connectedAt.replace("T", " ").slice(0, 19)}
          </p>
        )}

        {/* Result message */}
        {result && (
          <p
            className={`text-xs p-2 rounded-lg ${
              result.startsWith("Error")
                ? CHIP_TONE_CLASSES.down
                : CHIP_TONE_CLASSES.up
            }`}
          >
            {result}
            {resultBalances?.netLiquidation != null && (
              <>
                {" · NLV "}
                <Money value={Math.round(resultBalances.netLiquidation)} />
              </>
            )}
            {resultBalances?.cashBalance != null && (
              <>
                {" · Cash "}
                <Money value={Math.round(resultBalances.cashBalance)} />
              </>
            )}
          </p>
        )}
      </div>
    </>
  );
}
