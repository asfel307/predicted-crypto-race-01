#!/usr/bin/env node
// Steady Basis Momentum: live bot for make.fun predicted-crypto-race-01.
//
// Runs on the entrant's own machine against https://api.predicted.gg.
// Node 22 standard library only, global fetch, zero dependencies.
//
// Design in one paragraph: scoring is annualized MPPM(gamma = 10), so
// variance is punished hard and liquidation scores -100. This bot therefore
// trades small, long-only, unleveraged EMA momentum on BTC/ETH/SOL with
// tight exits, locks in split profits early, shrinks size in split 2, and
// stops entirely past a 0.6% drawdown. Every order is tagged
// mf1.<commit8>.<n> with n persisted before the order is sent.
//
// Env:
//   CT_API_KEY              required unless BOT_DRY_RUN=1
//   RACE_COMMIT8            required unless BOT_DRY_RUN=1, 8 hex chars
//   PREDICTED_API_URL       default https://api.predicted.gg
//   BOT_STATE               state file, default bot-state.json next to bot
//   BOT_LOG                 optional log file appended alongside stdout
//   BOT_DRY_RUN=1           price feed + strategy only, simulated account,
//                           no API key, no orders ever sent
//   BOT_FLATTEN_ON_SIGTERM=1  flatten all positions when SIGTERM arrives
//   BOT_TICK_MS             sampling interval override (default 25000)
//   BOT_MAX_TICKS           stop after N ticks (local testing)

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Race constants
// ---------------------------------------------------------------------------

const SPLIT1_START = Date.parse("2026-12-22T12:00:00Z");
const SPLIT1_END = Date.parse("2026-12-23T00:00:00Z");
const RACE_END = Date.parse("2026-12-23T12:00:00Z");
const FLATTEN_LEAD_MS = 10 * 60 * 1000; // flatten this long before a split ends
const GUARANTEE_LEAD_MS = 90 * 60 * 1000; // fill-guarantee window before split end

const SYMBOLS = ["BTC-USD", "ETH-USD", "SOL-USD"];
const KRAKEN_PAIR = { "BTC-USD": "XBTUSD", "ETH-USD": "ETHUSD", "SOL-USD": "SOLUSD" };

// Strategy parameters (see README for the reasoning).
const EMA_FAST_ALPHA = 2 / (12 + 1); // about 5 minutes at a 25s tick
const EMA_SLOW_ALPHA = 2 / (48 + 1); // about 20 minutes at a 25s tick
const WARMUP_SAMPLES = 24; // about 10 minutes before the first entry
const ENTRY_MARGIN = 0.0008; // fast EMA must beat slow EMA by 0.08%
const MAX_SYMBOL_FRACTION = 0.06; // at most 6% of equity per symbol
const MAX_TOTAL_FRACTION = 0.12; // at most 12% of equity exposed in total
const TAKE_PROFIT = 0.0035; // +0.35% from entry
const STOP_LOSS = 0.0018; // -0.18% from entry
const TIME_STOP_MS = 90 * 60 * 1000;
const COOLDOWN_MS = 20 * 60 * 1000; // per symbol, after any exit
const FAILED_ATTEMPT_COOLDOWN_MS = 5 * 60 * 1000;
const PROFIT_LOCK = 0.0025; // lock a split at +0.25% once fills are met
const DRAWDOWN_STOP = 0.006; // halt everything past 0.6% drawdown
const GUARANTEE_NOTIONAL_FRACTION = 0.01; // 1% of equity per round trip
const GUARANTEE_HOLD_MS = 45 * 1000;
const GUARANTEE_MAX_TRIPS_PER_SPLIT = 8;
const FILLS_REQUIRED = 10;
const FILLS_TARGET = 12;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DRY_RUN = process.env.BOT_DRY_RUN === "1";
const API_BASE = (process.env.PREDICTED_API_URL ?? "https://api.predicted.gg").replace(/\/+$/, "");
const API_KEY = process.env.CT_API_KEY ?? "";
const COMMIT8 = (process.env.RACE_COMMIT8 ?? (DRY_RUN ? "deadbeef" : "")).toLowerCase();
const STATE_PATH = process.env.BOT_STATE ?? path.join(scriptDir, "bot-state.json");
const LOG_PATH = process.env.BOT_LOG ?? "";
const TICK_MS = Math.max(1000, Number(process.env.BOT_TICK_MS ?? 25000) || 25000);
const MAX_TICKS = Number(process.env.BOT_MAX_TICKS ?? 0) || 0;
const FLATTEN_ON_SIGTERM = process.env.BOT_FLATTEN_ON_SIGTERM === "1";

if (!DRY_RUN && API_KEY.trim() === "") {
  console.error("bot.mjs: CT_API_KEY is required (or set BOT_DRY_RUN=1 for a local smoke test).");
  process.exit(1);
}
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("bot.mjs: RACE_COMMIT8 must be exactly 8 hex characters of the submitted commit.");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

function log(message) {
  const line = new Date().toISOString() + " " + message;
  console.log(line);
  if (LOG_PATH !== "") {
    try {
      fs.appendFileSync(LOG_PATH, line + "\n", "utf8");
    } catch {
      // A broken log file must never take the bot down.
    }
  }
}

function fmtMoney(value) {
  return Number.isFinite(value) ? value.toFixed(2) : "n/a";
}

function fmtPct(fraction) {
  return Number.isFinite(fraction) ? (fraction * 100).toFixed(3) + "%" : "n/a";
}

// ---------------------------------------------------------------------------
// Persistent state
//
// The order counter n lives here and is saved BEFORE each order is sent, so
// client_order_id values (the idempotency keys) can never repeat after a
// crash. Positions, split equity anchors, cooldowns and guarantee progress
// are kept here too so a restart resumes instead of starting blind.
// ---------------------------------------------------------------------------

function defaultState() {
  return {
    nextOrderN: 1,
    raceStartEquity: null,
    splitStartEquity: { 1: null, 2: null },
    split1NetFraction: null,
    positions: {}, // symbol -> { qty, entryPrice, entryTime, split }
    cooldownUntil: {}, // symbol -> epoch ms
    guarantee: null, // { symbol, qty, sellAfter, split }
    guaranteeTrips: { 1: 0, 2: 0 },
    localFills: 0,
    halted: false,
    haltReason: null,
  };
}

function loadState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    return { ...defaultState(), ...parsed };
  } catch {
    return defaultState();
  }
}

const state = loadState();

function saveState() {
  const tmpPath = STATE_PATH + ".tmp";
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, STATE_PATH);
}

// ---------------------------------------------------------------------------
// predicted.gg API
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function apiGet(pathname) {
  // GETs are safe to retry: 3 attempts with 1s/2s/4s backoff.
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(API_BASE + pathname, {
        headers: { Authorization: "Bearer " + API_KEY },
        signal: AbortSignal.timeout(15000),
      });
      const text = await response.text();
      let body = null;
      try {
        body = JSON.parse(text);
      } catch {
        body = { raw: text };
      }
      if (!response.ok) {
        throw new Error("HTTP " + response.status + " " + JSON.stringify(body).slice(0, 300));
      }
      return body;
    } catch (err) {
      lastError = err;
      if (attempt < 2) await sleep(1000 * 2 ** attempt);
    }
  }
  throw new Error("GET " + pathname + " failed: " + lastError.message);
}

function asArray(body, keys) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object") {
    for (const key of keys) {
      if (Array.isArray(body[key])) return body[key];
    }
  }
  return [];
}

function firstNumber(obj, keys) {
  if (!obj || typeof obj !== "object") return null;
  for (const key of keys) {
    const value = Number(obj[key]);
    if (obj[key] !== undefined && obj[key] !== null && Number.isFinite(value)) return value;
  }
  return null;
}

async function fetchAccount() {
  const body = await apiGet("/v1/account");
  const account = body && typeof body === "object" && body.account ? body.account : body;
  return {
    equity: firstNumber(account, ["equity", "portfolio_value", "balance", "net_liquidation_value"]),
    cash: firstNumber(account, ["cash", "buying_power", "available_cash"]),
    feesTotal: firstNumber(account, ["fees_total", "total_fees", "fees"]),
  };
}

async function fetchPositions() {
  const body = await apiGet("/v1/positions");
  const rows = asArray(body, ["positions", "data", "items"]);
  const positions = {};
  for (const row of rows) {
    const symbol = row.symbol ?? row.instrument;
    const qty = firstNumber(row, ["qty", "quantity", "shares", "amount"]);
    if (!symbol || qty === null || qty === 0) continue;
    positions[symbol] = {
      qty,
      avgEntryPrice: firstNumber(row, ["avg_entry_price", "average_entry_price", "entry_price", "avg_price"]),
    };
  }
  return positions;
}

async function fetchFillsCount() {
  const body = await apiGet("/v1/fills");
  const rows = asArray(body, ["fills", "data", "items"]);
  return rows.length;
}

// Place one tagged market order. The counter is incremented and persisted
// BEFORE the POST, so the client_order_id is burned even if the process
// dies mid-request. POSTs are never blindly retried: on failure the caller
// reconciles against account positions on the next tick, because a timed
// out POST may still have been accepted server-side.
async function placeOrder(symbol, side, qty, reason) {
  const n = state.nextOrderN;
  state.nextOrderN = n + 1;
  saveState();

  const clientOrderId = "mf1." + COMMIT8 + "." + n;
  const body = {
    client_order_id: clientOrderId,
    symbol,
    asset_class: "crypto",
    side,
    type: "market",
    time_in_force: "gtc",
    qty: formatQty(qty),
  };

  if (DRY_RUN) {
    log("DRY-RUN would " + side + " " + body.qty + " " + symbol + " (" + reason + ", " + clientOrderId + ")");
    state.localFills += 1;
    saveState();
    return { ok: true, dryRun: true, clientOrderId };
  }

  log("ORDER " + side + " " + body.qty + " " + symbol + " (" + reason + ", " + clientOrderId + ")");
  try {
    const response = await fetch(API_BASE + "/v1/orders", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + API_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    let receipt = null;
    try {
      receipt = JSON.parse(text);
    } catch {
      receipt = { raw: text };
    }
    if (!response.ok) {
      log("ORDER FAILED " + clientOrderId + " HTTP " + response.status + " " + JSON.stringify(receipt).slice(0, 300));
      return { ok: false, clientOrderId, status: response.status };
    }
    state.localFills += 1;
    saveState();
    log("ORDER ACCEPTED " + clientOrderId + " " + JSON.stringify(receipt).slice(0, 300));
    return { ok: true, clientOrderId, receipt };
  } catch (err) {
    // Ambiguous: the order may or may not exist server-side. Do not resend.
    // Position reconciliation next tick will adopt it if it landed.
    log("ORDER AMBIGUOUS " + clientOrderId + " " + err.message + " (not retrying; will reconcile)");
    return { ok: false, ambiguous: true, clientOrderId };
  }
}

function formatQty(qty) {
  // 8 decimal places, trailing zeros trimmed, never scientific notation.
  let text = qty.toFixed(8);
  if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
  return text === "" || text === "0" ? "0" : text;
}

// ---------------------------------------------------------------------------
// External price feed (predicted.gg serves no quotes)
// ---------------------------------------------------------------------------

async function fetchCoinbasePrice(symbol) {
  const response = await fetch(
    "https://api.exchange.coinbase.com/products/" + symbol + "/ticker",
    { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) }
  );
  if (!response.ok) throw new Error("coinbase HTTP " + response.status);
  const body = await response.json();
  const price = Number(body.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error("coinbase bad price");
  return price;
}

async function fetchKrakenPrice(symbol) {
  const pair = KRAKEN_PAIR[symbol];
  const response = await fetch("https://api.kraken.com/0/public/Ticker?pair=" + pair, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error("kraken HTTP " + response.status);
  const body = await response.json();
  const result = body && body.result ? Object.values(body.result)[0] : null;
  const price = result && Array.isArray(result.c) ? Number(result.c[0]) : NaN;
  if (!Number.isFinite(price) || price <= 0) throw new Error("kraken bad price");
  return price;
}

async function fetchPrice(symbol) {
  try {
    return await fetchCoinbasePrice(symbol);
  } catch (coinbaseErr) {
    try {
      const price = await fetchKrakenPrice(symbol);
      log("PRICE " + symbol + " coinbase failed (" + coinbaseErr.message + "), kraken fallback ok");
      return price;
    } catch (krakenErr) {
      log("PRICE " + symbol + " unavailable: coinbase " + coinbaseErr.message + ", kraken " + krakenErr.message);
      return null;
    }
  }
}

// ---------------------------------------------------------------------------
// Market state: EMAs per symbol, rebuilt from live samples after a restart.
// Warmup samples protect against acting on a half-formed trend.
// ---------------------------------------------------------------------------

const market = {}; // symbol -> { price, emaFast, emaSlow, samples }
for (const symbol of SYMBOLS) {
  market[symbol] = { price: null, emaFast: null, emaSlow: null, samples: 0 };
}

function updateMarket(symbol, price) {
  const m = market[symbol];
  m.price = price;
  m.samples += 1;
  m.emaFast = m.emaFast === null ? price : m.emaFast + EMA_FAST_ALPHA * (price - m.emaFast);
  m.emaSlow = m.emaSlow === null ? price : m.emaSlow + EMA_SLOW_ALPHA * (price - m.emaSlow);
}

function trendIsUp(symbol) {
  const m = market[symbol];
  return (
    m.samples >= WARMUP_SAMPLES &&
    m.price !== null &&
    m.emaFast > m.emaSlow * (1 + ENTRY_MARGIN) &&
    m.price > m.emaFast
  );
}

function trendReversed(symbol) {
  const m = market[symbol];
  return m.emaFast !== null && m.emaSlow !== null && m.emaFast < m.emaSlow;
}

// ---------------------------------------------------------------------------
// Split helpers
// ---------------------------------------------------------------------------

function currentSplit(now) {
  if (now < SPLIT1_END) return 1;
  if (now < RACE_END) return 2;
  return 0; // race over
}

function splitEnd(split) {
  return split === 1 ? SPLIT1_END : RACE_END;
}

function sizeFactor(split) {
  if (split === 1) return 1;
  // Split 2: shrink hard. A profitable split 1 is locked in at 0.25x size;
  // a losing split 1 gets a measured 0.5x, never a martingale.
  if (state.split1NetFraction !== null && state.split1NetFraction > 0) return 0.25;
  return 0.5;
}

function exposureNotional() {
  let total = 0;
  for (const symbol of Object.keys(state.positions)) {
    const price = market[symbol] && market[symbol].price;
    if (price) total += Math.abs(state.positions[symbol].qty) * price;
  }
  return total;
}

// ---------------------------------------------------------------------------
// Position bookkeeping
//
// Tracked positions are written optimistically BEFORE an entry order is
// sent. A definitive rejection removes the record; an ambiguous failure
// keeps it, and reconciliation against the account settles the truth. This
// makes double entries after a crash or timeout structurally impossible.
// ---------------------------------------------------------------------------

function reconcilePositions(apiPositions, now, split) {
  for (const symbol of Object.keys(apiPositions)) {
    if (!SYMBOLS.includes(symbol)) {
      log("RECONCILE ignoring unexpected position " + symbol + " qty " + apiPositions[symbol].qty);
      continue;
    }
    if (state.guarantee && state.guarantee.symbol === symbol && !state.positions[symbol]) {
      continue; // fill-guarantee lot, managed separately
    }
    if (!state.positions[symbol]) {
      const adopted = {
        qty: apiPositions[symbol].qty,
        entryPrice: apiPositions[symbol].avgEntryPrice ?? market[symbol].price ?? 0,
        entryTime: now,
        split,
        adopted: true,
      };
      state.positions[symbol] = adopted;
      log("RECONCILE adopted " + symbol + " qty " + adopted.qty + " entry " + adopted.entryPrice);
    }
  }
  for (const symbol of Object.keys(state.positions)) {
    if (apiPositions[symbol]) continue;
    const pos = state.positions[symbol];
    const ageMs = now - pos.entryTime;
    // Give a just-sent entry time to appear server-side before declaring it
    // gone; an exit that already filled removes the record immediately.
    if (pos.exitSentAt || ageMs > 120 * 1000) {
      log("RECONCILE " + symbol + " no longer held; clearing tracked position");
      delete state.positions[symbol];
      state.cooldownUntil[symbol] = Math.max(state.cooldownUntil[symbol] ?? 0, now + COOLDOWN_MS);
    }
  }
}

async function exitPosition(symbol, reason, now) {
  const pos = state.positions[symbol];
  if (!pos) return false;
  if (pos.exitSentAt && now - pos.exitSentAt < 3 * 60 * 1000) return false; // exit already in flight
  const side = pos.qty > 0 ? "sell" : "buy";
  pos.exitSentAt = now;
  saveState();
  const result = await placeOrder(symbol, side, Math.abs(pos.qty), reason);
  if (result.ok) {
    delete state.positions[symbol];
    state.cooldownUntil[symbol] = now + COOLDOWN_MS;
    saveState();
    log("EXIT " + symbol + " (" + reason + "), cooldown 20m");
    return true;
  }
  if (!result.ambiguous) {
    delete pos.exitSentAt; // definitive rejection: retry on a later tick
    saveState();
    log("EXIT FAILED " + symbol + " (" + reason + "), will retry");
  }
  return false;
}

async function flattenAll(reason, now) {
  let attempted = 0;
  for (const symbol of Object.keys(state.positions)) {
    attempted += 1;
    await exitPosition(symbol, "flatten: " + reason, now);
  }
  if (state.guarantee) {
    const g = state.guarantee;
    state.guarantee = null;
    saveState();
    attempted += 1;
    await placeOrder(g.symbol, "sell", g.qty, "flatten guarantee lot: " + reason);
  }
  if (attempted > 0) log("FLATTEN (" + reason + ") attempted " + attempted + " exit(s)");
  return attempted;
}

function checkExits(now) {
  const exits = [];
  for (const symbol of Object.keys(state.positions)) {
    const pos = state.positions[symbol];
    const price = market[symbol].price;
    if (!price || !pos.entryPrice) continue;
    const pnlFraction = pos.qty > 0 ? price / pos.entryPrice - 1 : 1 - price / pos.entryPrice;
    let reason = null;
    if (pnlFraction >= TAKE_PROFIT) reason = "take-profit " + fmtPct(pnlFraction);
    else if (pnlFraction <= -STOP_LOSS) reason = "stop-loss " + fmtPct(pnlFraction);
    else if (now - pos.entryTime >= TIME_STOP_MS) reason = "time-stop 90m, pnl " + fmtPct(pnlFraction);
    else if (pos.qty > 0 && trendReversed(symbol)) reason = "trend reversed, pnl " + fmtPct(pnlFraction);
    else if (pos.qty < 0 && market[symbol].emaFast > market[symbol].emaSlow) {
      reason = "short trend reversed, pnl " + fmtPct(pnlFraction);
    }
    if (reason) exits.push([symbol, reason]);
  }
  return exits;
}

// ---------------------------------------------------------------------------
// Fill guarantee: small tagged round trips near a split end if the window
// fill count is short. Eligibility (>= 10 fills) is worth far more than the
// tiny cost of a 1%-of-equity round trip, so this runs even when profit is
// locked or trading is halted, but never inside the flatten window.
// ---------------------------------------------------------------------------

async function runGuarantee(now, split, equity, fills) {
  if (state.guarantee) {
    const g = state.guarantee;
    if (now >= g.sellAfter) {
      state.guarantee = null;
      saveState();
      const result = await placeOrder(g.symbol, "sell", g.qty, "fill guarantee sell");
      if (!result.ok && !result.ambiguous) {
        // Sell rejected: restore the lot so the next tick retries the sell
        // instead of forgetting a held position.
        state.guarantee = { ...g, sellAfter: now + 30 * 1000 };
        saveState();
      }
    }
    return;
  }

  const inWindow = now >= splitEnd(split) - GUARANTEE_LEAD_MS && now < splitEnd(split) - FLATTEN_LEAD_MS;
  if (!inWindow || fills >= FILLS_TARGET) return;
  if (fills >= FILLS_REQUIRED && (state.guaranteeTrips[split] ?? 0) === 0) return;
  if ((state.guaranteeTrips[split] ?? 0) >= GUARANTEE_MAX_TRIPS_PER_SPLIT) {
    log("GUARANTEE trip cap reached for split " + split + " at fills " + fills);
    return;
  }
  if (!equity || equity <= 0) return;

  const symbol = SYMBOLS.find((s) => !state.positions[s] && market[s].price);
  if (!symbol) return;
  const notional = equity * GUARANTEE_NOTIONAL_FRACTION;
  const qty = notional / market[symbol].price;
  if (formatQty(qty) === "0") return;

  state.guaranteeTrips[split] = (state.guaranteeTrips[split] ?? 0) + 1;
  state.guarantee = { symbol, qty, sellAfter: now + GUARANTEE_HOLD_MS, split };
  saveState();
  log(
    "GUARANTEE round trip " + state.guaranteeTrips[split] + " split " + split +
      ": buy " + formatQty(qty) + " " + symbol + " (fills " + fills + "/" + FILLS_TARGET + ")"
  );
  const result = await placeOrder(symbol, "buy", qty, "fill guarantee buy");
  if (!result.ok && !result.ambiguous) {
    state.guarantee = null;
    saveState();
    log("GUARANTEE buy rejected; will retry next tick if still short");
  }
}

// ---------------------------------------------------------------------------
// Entries: long-only EMA momentum, one new entry per tick at most so a
// correlated burst cannot fill the whole exposure cap in a single sample.
// ---------------------------------------------------------------------------

async function maybeEnter(now, split, equity, cash) {
  const factor = sizeFactor(split);
  const maxTotal = equity * MAX_TOTAL_FRACTION * factor;
  for (const symbol of SYMBOLS) {
    if (state.positions[symbol]) continue;
    if ((state.cooldownUntil[symbol] ?? 0) > now) continue;
    if (!trendIsUp(symbol)) continue;
    const price = market[symbol].price;
    let notional = equity * MAX_SYMBOL_FRACTION * factor;
    notional = Math.min(notional, maxTotal - exposureNotional());
    if (cash !== null && cash > 0) notional = Math.min(notional, cash);
    if (notional < 1) {
      log("ENTRY skipped " + symbol + ": notional " + fmtMoney(notional) + " below minimum");
      continue;
    }
    const qty = notional / price;
    if (formatQty(qty) === "0") continue;

    const m = market[symbol];
    log(
      "ENTRY signal " + symbol + " price " + price + " emaFast " + m.emaFast.toFixed(4) +
        " emaSlow " + m.emaSlow.toFixed(4) + " notional " + fmtMoney(notional) +
        " (" + fmtPct(notional / equity) + " of equity, split " + split + " factor " + factor + ")"
    );
    state.positions[symbol] = { qty, entryPrice: price, entryTime: now, split };
    saveState();
    const result = await placeOrder(symbol, "buy", qty, "ema momentum entry split " + split);
    if (!result.ok && !result.ambiguous) {
      delete state.positions[symbol];
      state.cooldownUntil[symbol] = now + FAILED_ATTEMPT_COOLDOWN_MS;
      saveState();
      log("ENTRY rejected " + symbol + "; cooldown 5m");
    }
    return; // at most one new entry per tick
  }
}

// ---------------------------------------------------------------------------
// One tick: sample prices, read the account, reconcile, enforce risk rules,
// exit, guarantee fills, then consider an entry. Returns true when the bot
// should stop (race over and flat, or past the post-race grace period).
// ---------------------------------------------------------------------------

const DRY_START_EQUITY = 100000;

async function tick() {
  const now = Date.now();
  const split = currentSplit(now);

  const prices = await Promise.all(SYMBOLS.map((symbol) => fetchPrice(symbol)));
  SYMBOLS.forEach((symbol, i) => {
    if (prices[i] !== null) updateMarket(symbol, prices[i]);
  });

  let equity = null;
  let cash = null;
  let feesTotal = null;
  let fills = state.localFills;

  if (DRY_RUN) {
    let unrealized = 0;
    for (const symbol of Object.keys(state.positions)) {
      const pos = state.positions[symbol];
      if (market[symbol].price && pos.entryPrice) {
        unrealized += pos.qty * (market[symbol].price - pos.entryPrice);
      }
    }
    equity = DRY_START_EQUITY + unrealized;
    cash = equity - exposureNotional();
    feesTotal = 0;
  } else {
    try {
      const account = await fetchAccount();
      equity = account.equity;
      cash = account.cash;
      feesTotal = account.feesTotal;
    } catch (err) {
      log("ACCOUNT unavailable: " + err.message);
    }
    try {
      const apiPositions = await fetchPositions();
      reconcilePositions(apiPositions, now, split === 0 ? 2 : split);
    } catch (err) {
      log("POSITIONS unavailable: " + err.message + " (keeping tracked positions)");
    }
    try {
      fills = await fetchFillsCount();
    } catch (err) {
      log("FILLS unavailable: " + err.message + " (using local count " + fills + ")");
    }
  }

  // Equity anchors: race start and each split start, recorded once.
  if (equity !== null && equity > 0) {
    let anchorsChanged = false;
    if (state.raceStartEquity === null) {
      state.raceStartEquity = equity;
      anchorsChanged = true;
      log("ANCHOR race start equity " + fmtMoney(equity));
    }
    if (split === 1 || split === 2) {
      if (state.splitStartEquity[split] === null) {
        state.splitStartEquity[split] = equity;
        anchorsChanged = true;
        log("ANCHOR split " + split + " start equity " + fmtMoney(equity));
      }
    }
    if (
      split === 2 &&
      state.split1NetFraction === null &&
      state.splitStartEquity[1] &&
      state.splitStartEquity[2]
    ) {
      state.split1NetFraction = state.splitStartEquity[2] / state.splitStartEquity[1] - 1;
      anchorsChanged = true;
      log(
        "SPLIT1 net " + fmtPct(state.split1NetFraction) +
          "; split 2 size factor " + sizeFactor(2)
      );
    }
    if (anchorsChanged) saveState();
  }

  const priceSummary = SYMBOLS.map((symbol) => {
    const m = market[symbol];
    if (m.price === null) return symbol + " n/a";
    const spread = m.emaSlow ? (m.emaFast / m.emaSlow - 1) : 0;
    return symbol + " " + m.price + " (ema spread " + fmtPct(spread) + ", n=" + m.samples + ")";
  }).join(" | ");
  log(
    "TICK split " + split + " equity " + fmtMoney(equity) + " cash " + fmtMoney(cash) +
      " fees " + fmtMoney(feesTotal) + " fills " + fills +
      " exposure " + fmtMoney(exposureNotional()) +
      " positions [" + Object.keys(state.positions).join(",") + "] " + priceSummary
  );

  if (equity === null || equity <= 0) {
    log("TICK no usable equity reading; skipping trading decisions");
    return split === 0 && now > RACE_END + 30 * 60 * 1000;
  }

  // Race over: flatten, then stop once flat (or after a 30 minute grace).
  if (split === 0) {
    await flattenAll("race ended", now);
    const flat = Object.keys(state.positions).length === 0 && !state.guarantee;
    if (flat) {
      log("RACE over and flat. Final equity " + fmtMoney(equity) + ", fills " + fills + ". Stopping.");
      return true;
    }
    if (now > RACE_END + 30 * 60 * 1000) {
      log("RACE over, grace period expired with positions still open. Stopping anyway.");
      return true;
    }
    return false;
  }

  // Hard drawdown stop: flatten and never enter again.
  if (!state.halted && state.raceStartEquity) {
    const drawdown = 1 - equity / state.raceStartEquity;
    if (drawdown > DRAWDOWN_STOP) {
      state.halted = true;
      state.haltReason = "drawdown " + fmtPct(drawdown) + " past " + fmtPct(DRAWDOWN_STOP) + " stop";
      saveState();
      log("HALT " + state.haltReason + "; flattening, no further entries");
    }
  }

  const inFlattenWindow = now >= splitEnd(split) - FLATTEN_LEAD_MS;
  const splitStart = state.splitStartEquity[split];
  const splitGain = splitStart ? equity / splitStart - 1 : 0;
  const profitLocked = splitGain >= PROFIT_LOCK && fills >= FILLS_REQUIRED;
  if (profitLocked && Object.keys(state.positions).length > 0) {
    log("PROFIT LOCK split " + split + " gain " + fmtPct(splitGain) + ", fills " + fills + "; flattening");
  }

  if (state.halted) {
    await flattenAll("halted: " + state.haltReason, now);
  } else if (inFlattenWindow) {
    await flattenAll("split " + split + " ending", now);
  } else if (profitLocked) {
    await flattenAll("profit lock split " + split, now);
  } else {
    for (const [symbol, reason] of checkExits(now)) {
      await exitPosition(symbol, reason, now);
    }
  }

  // Fill guarantee runs in its window even when locked or halted, but the
  // flatten window above has already closed it off for this split.
  if (!inFlattenWindow) {
    await runGuarantee(now, split, equity, fills);
  } else if (state.guarantee) {
    await runGuarantee(now, split, equity, fills); // still sell a held lot
  }

  const entriesAllowed =
    !state.halted &&
    !inFlattenWindow &&
    !profitLocked &&
    now >= SPLIT1_START &&
    !state.guarantee;
  if (entriesAllowed) {
    await maybeEnter(now, split, equity, cash);
  } else if (now < SPLIT1_START) {
    log("WAIT race split 1 has not started yet; warming up EMAs only");
  }

  return false;
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

let sigtermReceived = false;
process.on("SIGTERM", () => {
  sigtermReceived = true;
  log("SIGTERM received; will " + (FLATTEN_ON_SIGTERM ? "flatten and stop" : "stop after this tick"));
});
process.on("SIGINT", () => {
  sigtermReceived = true;
  log("SIGINT received; will " + (FLATTEN_ON_SIGTERM ? "flatten and stop" : "stop after this tick"));
});

async function main() {
  log(
    "START Steady Basis Momentum " + (DRY_RUN ? "(DRY RUN, no orders) " : "") +
      "commit8 " + COMMIT8 + " api " + API_BASE + " tick " + TICK_MS + "ms state " + STATE_PATH
  );
  log(
    "RULES long-only EMA momentum, max " + fmtPct(MAX_SYMBOL_FRACTION) + "/symbol, " +
      fmtPct(MAX_TOTAL_FRACTION) + " total, TP " + fmtPct(TAKE_PROFIT) + ", SL " + fmtPct(STOP_LOSS) +
      ", drawdown stop " + fmtPct(DRAWDOWN_STOP) + ", next order n=" + state.nextOrderN
  );

  let ticks = 0;
  for (;;) {
    const startedAt = Date.now();
    let stop = false;
    try {
      stop = await tick();
    } catch (err) {
      log("TICK ERROR " + err.message + " (continuing next tick)");
    }
    ticks += 1;
    if (stop) break;
    if (MAX_TICKS > 0 && ticks >= MAX_TICKS) {
      log("STOP reached BOT_MAX_TICKS=" + MAX_TICKS);
      break;
    }
    if (sigtermReceived) {
      if (FLATTEN_ON_SIGTERM && !DRY_RUN) {
        try {
          await flattenAll("SIGTERM", Date.now());
        } catch (err) {
          log("SIGTERM flatten error: " + err.message);
        }
      }
      log("STOP signal received");
      break;
    }
    const elapsed = Date.now() - startedAt;
    await sleep(Math.max(250, TICK_MS - elapsed));
  }
  saveState();
  log("DONE");
}

main().catch((err) => {
  console.error("bot.mjs fatal: " + err.message);
  process.exit(1);
});
