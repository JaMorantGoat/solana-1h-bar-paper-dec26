// Solana 1H Bar Paper Sprint (Dec 26) — make.fun bounty entry.
// https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c
//
// Deterministic paper-trading bot for the house `solana-bars-1h` replay
// (agent-fun/bars-replay/v1): the hello message names seven symbols,
// each batch carries one hourly bar per symbol, and the orders decided
// on a bar fill at the next bar's open. Long-only, 25% per-name cap,
// ranked by net PnL on a forward 72-hour window, paid only for beating
// the equal-weight buy-and-hold baseline (guardrails: >= 8 trades,
// max drawdown <= 25%).
//
// Idea: on a 72-bar horizon with ~30 bps round-trip cost (10 bps fee +
// 5 bps slippage per side, plus pool impact), signal-chasing churn is
// the main controllable loss, and beating buy-and-hold is mostly about
// exposure: be nearly fully invested in a clear uptrend, light in a
// downtrend, and pick names with volatility-adjusted momentum between
// those poles. So this bot rebalances only every 12 bars toward a
// regime target, keeps sticky holdings, and ignores small drifts.
//
//   regime   trigger                              exposure / picks
//   up       median 12-bar return > +0.8%,        97% / top 4
//            breadth >= 5 of 7 rising
//   neutral  otherwise                            55% / top 4 (+sticky)
//   down     median 12-bar < -1% or breadth <= 2  32% / top 3
//   severe   median 12-bar < -2.5% (or crash)     5% / best 2 defensive
//
// Names are scored by vol-adjusted 6/12/24-bar momentum plus EMA(12)
// trend distance minus a small 3-bar reversal term; weights are
// inverse-volatility with a defensive tilt (SOL/WETH/JITOSOL), capped
// at 24.5% per name. It starts with a light defensive-tilted basket so
// a rising window is not missed while the first signal forms, then the
// regime system takes over from bar 12 (straight away if the window
// opens with 12+ warm-up bars). Wide risk brakes: -9% from entry,
// -11% trailing after +6%, 12-bar cooldown; a 6-bar median crash
// below -4% cuts to the severe target between rebalances; an 8%
// portfolio drawdown scales target exposure down.
//
// Local iteration record (official grade-local on the kit dev window,
// 136 bars, plus an independent simulator: next-open fills, 15 bps per
// side, over 66 rolling 72-bar windows = 33 starts x sign-flipped
// mirror, so the bot is not tuned to one falling window):
//   v1  init 25%, neutral 60%, down 30%, bands 4%/7%:
//       dev net +1.43 USDC, 45 trades, fees 60.77, drawdown 2.85%.
//   v2  init 20%, neutral 55%, down 32%, bands 5%/8.5% (this file):
//       dev net +37.83 USDC, 44 trades, fees 58.75, drawdown 2.70%,
//       guardrails met, regrade reproduced byte for byte.
//       Rolling windows: median margin over buy-and-hold +17.2 USDC,
//       mean +22.2, beating buy-and-hold in 34/66 windows.
//   Neighbours checked in the simulator and rejected: rebalance every
//   6/8 bars (median margin -14.7/-32.5, churn), every 16/24 (mean
//   margin negative), neutral 45%/65%/75%, down 15%/20%/45%, init
//   10%/35%, bands 3%/5% and 6%/10%, up-threshold 0%/0.4%/1.5%, no
//   reversal term or double it, top-3/top-5 up picks, and a 6-bar
//   fast up-check (mean margin -2.0, whipsaw). The shipped values sit
//   at the centre of the plateau those checks map out.
//
// Determinism: no clock, environment or randomness; float64 arithmetic
// on bar data only, universe-order tie-breaking, sorted order emission.
// Two runs produce byte-identical action logs.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const DEFENSIVE = new Set(['SOL', 'WETH', 'JITOSOL']);
const INIT_EXPO = 0.2;
const EXPO = { up: 0.97, neutral: 0.55, down: 0.32, severe: 0.05 };
const MAX_WEIGHT = 0.245;
const ADD_BAND = 0.05;
const TRIM_BAND = 0.085;
const BUY_SLIPPAGE_BPS = 250;
const SELL_SLIPPAGE_BPS = 400;

const closes = new Map<string, number[]>();
const ema12 = new Map<string, number>();
const entryPx = new Map<string, number>();
const peakPx = new Map<string, number>();
const cooledUntil = new Map<string, number>();
let deferredBuys: Map<string, number> | null = null;
let started = false;
let equityPeak = 0;

function spot(state: BarsState, symbol: string): number | null {
  const close = state.close(symbol);
  const info = state.symbols.get(symbol);
  if (close === null || info === undefined) return null;
  return Number(close) / 10 ** info.price_scale;
}

function retOver(symbol: string, bars: number): number {
  const h = closes.get(symbol) ?? [];
  const k = Math.min(bars, h.length - 1);
  return k <= 0 ? 0 : h[h.length - 1] / h[h.length - 1 - k] - 1;
}

function hourlyVol(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const k = Math.min(24, h.length - 1);
  if (k < 3) return 0.01;
  const rets: number[] = [];
  for (let i = h.length - k; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.002);
}

function medianOf(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function pricedSymbols(state: BarsState): string[] {
  return state.hello.symbols.map((s) => s.symbol).filter((s) => spot(state, s) !== null);
}

/** Target weights (fraction of equity) for the current regime. */
function regimeWeights(state: BarsState, forceSevere: boolean): Map<string, number> {
  const symbols = pricedSymbols(state);
  const score = new Map<string, number>();
  for (const s of symbols) {
    const v = hourlyVol(s);
    const price = spot(state, s)!;
    const trend = price / (ema12.get(s) ?? price) - 1;
    score.set(
      s,
      0.3 * (retOver(s, 6) / (v * Math.sqrt(6))) +
        0.4 * (retOver(s, 12) / (v * Math.sqrt(12))) +
        0.3 * (retOver(s, 24) / (v * Math.sqrt(24))) +
        0.35 * (trend / Math.max(v, 0.005)) -
        0.3 * (retOver(s, 3) / (v * Math.sqrt(3))),
    );
  }
  const ranked = [...symbols].sort((a, b) => score.get(b)! - score.get(a)!);
  const rank = new Map(ranked.map((s, i) => [s, i]));
  const breadth = symbols.filter((s) => retOver(s, 12) > 0).length;
  const med12 = medianOf(symbols.map((s) => retOver(s, 12)));

  let picks: string[];
  let regime: keyof typeof EXPO;
  if (forceSevere || med12 < -0.025 || (med12 < -0.01 && breadth <= 1)) {
    picks = ranked.filter((s) => DEFENSIVE.has(s)).slice(0, 2);
    regime = 'severe';
  } else if (med12 < -0.01 || breadth <= 2) {
    picks = ranked.filter((s) => score.get(s)! > -0.5).slice(0, 3);
    regime = 'down';
  } else if (med12 > 0.008 && breadth >= 5) {
    picks = ranked.slice(0, 4);
    regime = 'up';
  } else {
    picks = ranked.slice(0, 4);
    regime = 'neutral';
  }
  let expo = EXPO[regime];
  if (regime === 'neutral' || regime === 'up') {
    for (const s of state.positions.keys()) {
      if ((rank.get(s) ?? 99) <= 4 && !picks.includes(s)) picks.push(s);
    }
  }
  picks = picks.filter((s) => state.seq >= (cooledUntil.get(s) ?? -1));
  if (picks.length === 0) {
    // The fallback respects the stop-loss cooldown too: re-buying a name
    // just stopped out would defeat the brake. If every defensive name
    // is cooling down, hold cash until the next check.
    picks = ranked
      .filter((s) => DEFENSIVE.has(s) && state.seq >= (cooledUntil.get(s) ?? -1))
      .slice(0, 2);
    expo = Math.min(expo, EXPO.severe);
  }

  const raw = new Map<string, number>();
  for (const s of picks) {
    const tilt = (DEFENSIVE.has(s) ? 1.3 : 1.0) * (1.15 - 0.07 * rank.get(s)!);
    raw.set(s, tilt / hourlyVol(s));
  }
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  const target = new Map<string, number>();
  for (const s of picks) target.set(s, Math.min(MAX_WEIGHT, (expo * raw.get(s)!) / total));
  for (let pass = 0; pass < 3; pass++) {
    const placed = [...target.values()].reduce((a, b) => a + b, 0);
    const room = picks.filter((s) => target.get(s)! < MAX_WEIGHT - 0.001);
    if (expo - placed < 0.002 || room.length === 0) break;
    for (const s of room) {
      target.set(s, Math.min(MAX_WEIGHT, target.get(s)! + (expo - placed) / room.length));
    }
  }
  return target;
}

function equityUsd(state: BarsState): number {
  return Number(state.equity) / 10 ** state.hello.capital.quote_scale;
}

function heldUsd(state: BarsState, symbol: string): number {
  const pos = state.positions.get(symbol);
  if (pos === undefined) return 0;
  return Number(state.value(symbol, pos.qty)) / 10 ** state.hello.capital.quote_scale;
}

/** Buys that lift holdings toward target; `force` skips the add band (entry basket). */
function buysToward(
  state: BarsState,
  target: Map<string, number>,
  force = false,
): OrderInput[] {
  const eq = equityUsd(state);
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  let cashLeft = state.cash;
  const orders: OrderInput[] = [];
  for (const symbol of [...target.keys()].sort()) {
    const gap = target.get(symbol)! * eq - heldUsd(state, symbol);
    if (gap <= (force ? 50 : Math.max(50, ADD_BAND * eq))) continue;
    let notional = BigInt(Math.floor(gap * 10 ** state.hello.capital.quote_scale));
    const room = state.weightRoom(symbol);
    if (notional > room) notional = room;
    if (notional > cashLeft) notional = cashLeft;
    if (notional < minNotional) continue;
    cashLeft -= notional;
    orders.push({
      side: 'buy',
      symbol,
      notional_quote_units: notional,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

/** Sells for names leaving the target, stopped names, and oversized trims. */
function sellsToward(
  state: BarsState,
  target: Map<string, number>,
  stopped: Set<string>,
): OrderInput[] {
  const eq = equityUsd(state);
  const orders: OrderInput[] = [];
  for (const symbol of [...state.positions.keys()].sort()) {
    const pos = state.positions.get(symbol)!;
    const current = heldUsd(state, symbol);
    const want = (target.get(symbol) ?? 0) * eq;
    if (stopped.has(symbol) || !target.has(symbol)) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
    } else if (current - want > Math.max(50, TRIM_BAND * eq) && current > 0) {
      const frac = BigInt(Math.floor(((current - want) / current) * 1_000_000));
      const qty = (pos.qty * frac) / 1_000_000n;
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

function starterBasket(state: BarsState): Map<string, number> {
  const priced = pricedSymbols(state);
  const base = new Map(priced.map((s) => [s, DEFENSIVE.has(s) ? 0.16 : 0.11]));
  const total = [...base.values()].reduce((a, b) => a + b, 0);
  return new Map([...base].map(([s, w]) => [s, (w * INIT_EXPO) / total]));
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const info = state.symbols.get(bar.symbol);
      if (info === undefined) continue;
      const price = Number(BigInt(bar.c)) / 10 ** info.price_scale;
      const h = closes.get(bar.symbol) ?? [];
      h.push(price);
      closes.set(bar.symbol, h);
      const prev = ema12.get(bar.symbol);
      ema12.set(bar.symbol, prev === undefined ? price : prev + (2 / 13) * (price - prev));
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const info = state.symbols.get(fill.symbol);
      if (info === undefined) continue;
      const price = Number(BigInt(fill.price)) / 10 ** info.price_scale;
      if (fill.side === 'buy') {
        const heldQty = Number(state.positions.get(fill.symbol)?.qty ?? 0n);
        const fillQty = Number(BigInt(fill.qty));
        const prevEntry = entryPx.get(fill.symbol);
        const fresh = prevEntry === undefined || heldQty <= fillQty;
        entryPx.set(
          fill.symbol,
          fresh ? price : (prevEntry * (heldQty - fillQty) + price * fillQty) / heldQty,
        );
        peakPx.set(fill.symbol, fresh ? price : Math.max(peakPx.get(fill.symbol) ?? price, price));
      } else if (!state.positions.has(fill.symbol)) {
        entryPx.delete(fill.symbol);
        peakPx.delete(fill.symbol);
      }
    }
    if (state.warmingUp) return [];

    const rel = state.seq - state.warmupBars;
    const eq = equityUsd(state);
    equityPeak = Math.max(equityPeak, eq);

    const stopped = new Set<string>();
    for (const symbol of state.positions.keys()) {
      const price = spot(state, symbol);
      if (price === null) continue;
      if (!entryPx.has(symbol)) entryPx.set(symbol, price);
      const peak = Math.max(peakPx.get(symbol) ?? price, price);
      peakPx.set(symbol, peak);
      const entry = entryPx.get(symbol)!;
      if (price < entry * 0.91 || (peak > entry * 1.06 && price < peak * 0.89)) {
        stopped.add(symbol);
      }
    }

    if (!started) {
      if (pricedSymbols(state).length === 0) return [];
      started = true;
      const barsSeen = Math.max(...pricedSymbols(state).map((s) => (closes.get(s) ?? []).length));
      return barsSeen >= 13
        ? buysToward(state, regimeWeights(state, false))
        : buysToward(state, starterBasket(state), true);
    }

    // Retry starter buys the market refused, while still early and light.
    if (rel <= 3 && state.positions.size < 5 && deferredBuys === null && stopped.size === 0) {
      const orders = buysToward(state, starterBasket(state), true);
      if (orders.length > 0) return orders;
    }

    // Buys funded by last bar's sells (proceeds never fund same-reply buys).
    if (deferredBuys !== null && stopped.size === 0) {
      const target = deferredBuys;
      deferredBuys = null;
      return buysToward(state, target);
    }

    const isRebalance = rel >= 12 && (rel - 12) % 12 === 0;
    const symbols = pricedSymbols(state);
    const crash =
      rel >= 6 &&
      !isRebalance &&
      rel % 6 === 0 &&
      symbols.length > 0 &&
      medianOf(symbols.map((s) => retOver(s, 6))) < -0.04;
    if (!isRebalance && !crash && stopped.size === 0) return [];

    deferredBuys = null;
    let target = regimeWeights(state, crash);
    if (equityPeak > 0 && 1 - eq / equityPeak > 0.08) {
      target = new Map([...target].map(([s, w]) => [s, w * 0.55]));
    }
    for (const s of stopped) {
      target.delete(s);
      cooledUntil.set(s, state.seq + 12);
    }
    const sells = sellsToward(state, target, stopped);
    if (sells.length > 0) {
      deferredBuys = target;
      return sells;
    }
    return buysToward(state, target);
  },
});
