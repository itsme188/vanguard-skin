import type { LiveWriteSkipReason } from "@/lib/calendar/live-write-gate";

export type TwsConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export interface TwsConfig {
  host: string; // default '127.0.0.1'
  port: number; // default 7497 (paper) or 7496 (live)
  clientId: number; // default 0
}

export interface TwsStatus {
  state: TwsConnectionState;
  host: string;
  port: number;
  clientId: number;
  serverVersion?: number;
  connectedAt?: string; // ISO timestamp
  error?: string;
}

export interface PriceFetchResult {
  symbol: string;
  securityId: number;
  barsInserted: number;
  barsSkipped: number;
  dateRange: { from: string; to: string } | null;
  error?: string;
}

export interface PriceFetchProgress {
  current: number; // 1-based index
  total: number;
  symbol: string;
  status: "fetching" | "done" | "error" | "rate_limited" | "skipped" | "no_price";
  result?: PriceFetchResult;
  waitingSeconds?: number; // estimated seconds until rate limit clears
}

/** A single OHLCV bar for candlestick charting. */
export interface OhlcvBar {
  date: string; // YYYY-MM-DD (daily) or YYYY-MM-DD HH:MM (intraday)
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number | null;
}

/** Discriminator for the prices API route. */
export type PriceFetchMode = "snapshot" | "historical";

/** Result from a single snapshot price fetch. */
export interface SnapshotPriceResult {
  symbol: string;
  securityId: number;
  price: number | null;
  tickType: string; // which tick provided the price (e.g., "LAST", "CLOSE")
  /**
   * The date `price` was stored under: today for a session price, the
   * previous trading day for a close read before the 20:00 rollover
   * (lib/tws/snapshot.ts, 2026-12-08). Null when nothing was stored.
   */
  priceDate?: string | null;
  error?: string;
}

export interface EnrichResult {
  symbol: string;
  securityId: number;
  enriched: boolean;
  sector?: string;
  industry?: string;
  exchange?: string;
  conId?: number;
  /** True when this enrich pass corrected security_type NULL/'Stock' -> 'ETF'
   *  from IBKR contract-details stockType (see shouldRetypeAsEtf). */
  retypedToEtf?: boolean;
  error?: string;
}

/** Progress updates during portfolio sync. */
export interface PositionSyncProgress {
  phase: "positions" | "committing" | "prices" | "account_summary" | "recomputing";
  message: string;
  current?: number;
  total?: number;
}

/** Final result of a portfolio sync. */
export interface PositionSyncResult {
  positionsSynced: number;
  securitiesCreated: number;
  securitiesUpdated: number;
  pricesSaved: number;
  netLiquidation: number | null;
  cashBalance: number | null;
  snapshotInserted: boolean;
  valuationsRecomputed: boolean;
  /** Same-day tws ghost rows removed (positions closed between intraday syncs). */
  staleRowsRemoved: number;
  /**
   * Why no holdings, price or account snapshot row was written (security
   * metadata still updated): "market_closed" when today (Eastern) is a
   * weekend or full NYSE holiday (DECISIONS 2026-10-26 item 1);
   * "after_trade_date_rollover" from 20:00 Eastern on a trading day, when new
   * fills belong to the next trade date (plan 2026-11-27 D6/D7). Null when
   * the rows were written. See lib/calendar/live-write-gate.ts.
   */
  skippedReason: LiveWriteSkipReason | null;
}
