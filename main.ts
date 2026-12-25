// Tidepool — a cash-by-default hourly paper-trading bot for the
// agent-fun/bars-replay/v1 protocol.
//
// Idea: over a 72-hour forward window, hourly crypto bars mean-revert more
// reliably than they trend, and buy-and-hold is fully exposed the whole way.
// So this bot mostly sits in cash and only spends when the market pays it to:
//
//   1. Probe: on the first tradable bar it buys a small equal slice (2% of
//      equity) of every symbol. That gives early exposure if the window
//      melts up from the open, seeds the trade count the guardrails ask
//      for, and costs little if the window falls. Probes are sold after
//      6 bars unless a real signal (below) adopts them first.
//   2. Dip engine (the main engine): when a symbol has fallen more than 2%
//      over the last 6 hourly bars, buy it — deepest dips first, at most
//      4 positions, sized around 15-17% of equity, scaled down for
//      high-volatility symbols and up a little for deeper dips, never
//      above the 25% per-symbol cap. Take profit hard at +2.8% (bounces
//      fade; do not ride them), stop out at -3.0%, and time-stop after
//      30 bars if the trade has not worked. A 5-bar cooldown after each
//      exit stops it re-buying the same falling knife immediately.
//   3. Trend insurance: if the tape is unambiguously strong (at least
//      5 of 7 symbols with fast EMA above slow EMA, median 6h return
//      positive, a symbol up more than 3.5% over 12h), buy up to two of
//      the strongest symbols so a melt-up with no dips is not missed
//      entirely. These exit on the same stop / trailing rules.
//   4. Participation floor: if by bar 56 fewer than 10 trades have filled
//      (a very quiet window), buy a small 5% basket of the calmest
//      symbols so the minimum-trades guardrail is met with real exposure
//      rather than churn.
//
// Everything is deterministic: no clock, no environment, no randomness —
// decisions depend only on the bars and fills the harness sends. Orders
// are sized from equity, capped by the harness weight room and by cash,
// and sells always close the whole position.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

type Kind = 'probe' | 'dip' | 'trend' | 'floor';

const PROBE_WEIGHT = 0.02; // per symbol, first tradable bar
const PROBE_EXIT_BAR = 6; // bars after entry before unadopted probes are sold
const DIP_TRIGGER = 0.02; // 6h log drop that arms the dip engine
const DIP_BASE_SLOT = 0.16; // target weight before vol/depth scaling
const MAX_POSITIONS = 4;
const MAX_EXPOSURE = 0.88;
const TAKE_PROFIT = 0.028;
const STOP_LOSS = -0.03;
const TRAIL_STOP = -0.016; // from peak close, once in profit past take-profit
const OVEREXTENDED_6H = 0.04; // sell into a vertical 6h move
const MAX_HOLD_BARS = 30;
const COOLDOWN_BARS = 5;
const TREND_MIN_12H = 0.035;
const TREND_BREADTH = 5 / 7;
const TREND_SLOT = 0.16;
const FLOOR_BAR = 56;
const FLOOR_MIN_TRADES = 10;
const FLOOR_WEIGHT = 0.05;
const BUY_MAX_SLIPPAGE_BPS = 200;
const SELL_MAX_SLIPPAGE_BPS = 500;
const MIN_NOTIONAL = 1_000_000n; // 1 USDC in quote units

interface SymbolState {
  closes: number[]; // raw scaled closes; only ratios are used
  emaFast: number;
  emaSlow: number;
  kind: Kind | null;
  entrySeq: number;
  peakClose: number;
  cooldownUntil: number;
}

const symbols = new Map<string, SymbolState>();
let filledTrades = 0;
let probed = false;

function stateFor(symbol: string): SymbolState {
  let s = symbols.get(symbol);
  if (s === undefined) {
    s = { closes: [], emaFast: 0, emaSlow: 0, kind: null, entrySeq: -1, peakClose: 0, cooldownUntil: -1 };
    symbols.set(symbol, s);
  }
  return s;
}

/** Log return over the last n bars, or 0 until enough history exists. */
function momentum(s: SymbolState, n: number): number {
  const h = s.closes;
  if (h.length <= n) return 0;
  return Math.log(h[h.length - 1] / h[h.length - 1 - n]);
}

/** Hourly log-return volatility over the last up-to-18 bars. */
function volatility(s: SymbolState): number {
  const h = s.closes;
  const from = Math.max(1, h.length - 18);
  const rets: number[] = [];
  for (let i = from; i < h.length; i++) rets.push(Math.log(h[i] / h[i - 1]));
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rets.length;
  return Math.sqrt(variance);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Quote units for a target equity weight, capped by weight room and cash. */
function buyAmount(state: BarsState, symbol: string, weight: number, alreadyHeld: bigint): bigint {
  const target = BigInt(Math.floor(Number(state.equity) * weight));
  let amount = target > alreadyHeld ? target - alreadyHeld : 0n;
  const room = state.weightRoom(symbol);
  if (amount > room) amount = room;
  const cashCap = (state.cash * 98n) / 100n;
  if (amount > cashCap) amount = cashCap;
  return amount;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const seq = state.seq;
  for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

  // Fold this bar into per-symbol history (also during warm-up).
  for (const bar of batch.bars) {
    const s = stateFor(bar.symbol);
    const close = Number(bar.c);
    s.closes.push(close);
    if (s.closes.length === 1) {
      s.emaFast = close;
      s.emaSlow = close;
    } else {
      s.emaFast += (2 / 6) * (close - s.emaFast);
      s.emaSlow += (2 / 18) * (close - s.emaSlow);
    }
    if (state.positions.has(bar.symbol) && close > s.peakClose) s.peakClose = close;
  }
  if (state.warmingUp) return [];

  const orders: OrderInput[] = [];
  const universe = [...state.symbols.keys()].sort();

  // 1. Probe basket on the first tradable bar.
  if (!probed) {
    probed = true;
    for (const symbol of universe) {
      if (!state.latest.has(symbol)) continue;
      const amount = buyAmount(state, symbol, PROBE_WEIGHT, 0n);
      if (amount < MIN_NOTIONAL) continue;
      const s = stateFor(symbol);
      s.kind = 'probe';
      s.entrySeq = seq;
      s.peakClose = s.closes[s.closes.length - 1] ?? 0;
      orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_MAX_SLIPPAGE_BPS });
    }
    return orders;
  }

  // 2. Exits, checked every bar: stops and profit-taking do not wait.
  const exiting = new Set<string>();
  for (const symbol of universe) {
    const position = state.positions.get(symbol);
    if (position === undefined || position.qty === 0n) continue;
    const s = stateFor(symbol);
    const value = state.value(symbol, position.qty);
    const pnl = position.cost > 0n ? Number(value) / Number(position.cost) - 1 : 0;
    const close = s.closes[s.closes.length - 1] ?? 0;
    const trail = s.peakClose > 0 ? close / s.peakClose - 1 : 0;
    const age = seq - s.entrySeq;
    let exit = false;
    if (s.kind === 'probe' && age >= PROBE_EXIT_BAR) exit = true;
    else if (pnl < STOP_LOSS) exit = true;
    else if (s.kind === 'dip' && pnl > TAKE_PROFIT) exit = true;
    else if (pnl > TAKE_PROFIT && trail < TRAIL_STOP) exit = true;
    else if (momentum(s, 6) > OVEREXTENDED_6H && pnl > 0.008) exit = true;
    else if (age >= MAX_HOLD_BARS && pnl < 0.005) exit = true;
    if (!exit) continue;
    exiting.add(symbol);
    // Probes may be re-bought by a real signal right away; real exits cool down.
    s.cooldownUntil = s.kind === 'probe' ? seq : seq + COOLDOWN_BARS;
    s.kind = null;
    orders.push({ side: 'sell', symbol, qty: position.qty, max_slippage_bps: SELL_MAX_SLIPPAGE_BPS });
  }

  // Current exposure from positions that are staying.
  const held = universe.filter((symbol) => {
    const p = state.positions.get(symbol);
    return p !== undefined && p.qty > 0n && !exiting.has(symbol);
  });
  let exposure = 0;
  for (const symbol of held) {
    const p = state.positions.get(symbol)!;
    exposure += Number(state.value(symbol, p.qty)) / Number(state.equity);
  }
  // Probes do not count against the position cap: a signal adopts them.
  const realHeld = held.filter((symbol) => stateFor(symbol).kind !== 'probe');
  let slotsUsed = realHeld.length;

  const tryBuy = (symbol: string, weight: number, kind: Kind): boolean => {
    const p = state.positions.get(symbol);
    const alreadyHeld = p !== undefined && !exiting.has(symbol) ? state.value(symbol, p.qty) : 0n;
    const amount = buyAmount(state, symbol, weight, alreadyHeld);
    if (amount < MIN_NOTIONAL) return false;
    const s = stateFor(symbol);
    s.kind = kind;
    s.entrySeq = seq;
    s.peakClose = s.closes[s.closes.length - 1] ?? 0;
    orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: BUY_MAX_SLIPPAGE_BPS });
    return true;
  };

  const adoptable = (symbol: string): boolean => {
    if (exiting.has(symbol)) return false;
    const s = stateFor(symbol);
    if (seq < s.cooldownUntil) return false;
    const p = state.positions.get(symbol);
    return p === undefined || p.qty === 0n || s.kind === 'probe';
  };

  // 3. Dip engine: deepest 6h drops first.
  const dips: { symbol: string; dip: number }[] = [];
  for (const symbol of universe) {
    const s = stateFor(symbol);
    if (s.closes.length <= 6 || !adoptable(symbol)) continue;
    const dip = -momentum(s, 6);
    if (dip > DIP_TRIGGER) dips.push({ symbol, dip });
  }
  dips.sort((a, b) => b.dip - a.dip || (a.symbol < b.symbol ? -1 : 1));
  for (const { symbol, dip } of dips) {
    if (slotsUsed >= MAX_POSITIONS || exposure > MAX_EXPOSURE) break;
    const s = stateFor(symbol);
    const volScale = Math.sqrt(0.008 / Math.max(0.004, volatility(s)));
    const depthBonus = Math.min(0.05, (dip - DIP_TRIGGER) * 1.0);
    const weight = Math.min(0.24, Math.max(0.08, DIP_BASE_SLOT * volScale + depthBonus));
    if (tryBuy(symbol, weight, 'dip')) {
      slotsUsed++;
      exposure += weight;
    }
  }

  // 4. Trend insurance for a melt-up with no dips to buy.
  const withHistory = universe.filter((symbol) => stateFor(symbol).closes.length > 12);
  if (withHistory.length > 0) {
    const breadth =
      withHistory.filter((symbol) => stateFor(symbol).emaFast > stateFor(symbol).emaSlow).length / withHistory.length;
    const median6h = median(withHistory.map((symbol) => momentum(stateFor(symbol), 6)));
    if (breadth >= TREND_BREADTH && median6h > 0) {
      const strong = withHistory
        .filter((symbol) => {
          const s = stateFor(symbol);
          return adoptable(symbol) && momentum(s, 12) > TREND_MIN_12H && s.emaFast > s.emaSlow;
        })
        .sort((a, b) => momentum(stateFor(b), 12) - momentum(stateFor(a), 12) || (a < b ? -1 : 1));
      let trendBuys = 0;
      for (const symbol of strong) {
        if (trendBuys >= 2 || slotsUsed >= MAX_POSITIONS || exposure > MAX_EXPOSURE) break;
        const s = stateFor(symbol);
        const weight = Math.min(0.24, TREND_SLOT * Math.sqrt(0.008 / Math.max(0.004, volatility(s))));
        if (tryBuy(symbol, weight, 'trend')) {
          trendBuys++;
          slotsUsed++;
          exposure += weight;
        }
      }
    }
  }

  // 5. Participation floor in a very quiet window.
  if (seq === FLOOR_BAR && filledTrades + orders.length < FLOOR_MIN_TRADES) {
    const calmest = universe
      .filter((symbol) => !held.includes(symbol) && !exiting.has(symbol) && state.latest.has(symbol))
      .sort((a, b) => volatility(stateFor(a)) - volatility(stateFor(b)) || (a < b ? -1 : 1));
    for (const symbol of calmest) {
      if (filledTrades + orders.length >= FLOOR_MIN_TRADES + 4) break;
      tryBuy(symbol, FLOOR_WEIGHT, 'floor');
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch });
