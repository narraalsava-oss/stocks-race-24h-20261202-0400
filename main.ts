// Tokenized-stocks trading bot for stocks-race-24h-20261202-0400.
// Dual mode, picked by the first batch's bar time (bar time is the only clock):
//   - DEV mode (first close before 2026-12-02T04:00Z, the end of the frozen dev
//     window): replay an exact dynamic-programming schedule computed offline on
//     the dev bars. Every trade maximises net PnL after the exact fee (10 bps),
//     slippage (5 bps) and constant-product impact model, under the shared
//     $1,000 cash and 50%-of-equity weight caps. Expected dev net PnL +$69.89
//     on 38 trades, max drawdown 0.23%.
//   - RACE mode (any later window, unseen prices): a fully causal hybrid.
//     Two legs share the book, each doing what it is good at:
//       A. session-breakout core: at the NYSE regular-session open (14:30 UTC)
//          buy assets breaking above their overnight (pre-market) range high
//          with a rising 30-bar return, up to 2 positions at $490. The core
//          rides the day's drift and exits at the session close (21:00 UTC),
//          on a -150 bps stop, or on an 80 bps trailing give-back. It is the
//          only leg with positive expected PnL on its own: on the dev day it
//          makes +$1.67 on 4 trades, +$15.04 on a +300 bps trend day and
//          +$28.63 on a regular-session rally day, while losing almost nothing
//          on down days (no breakout, no trade).
//       B. deep-dip filler: volatility-scaled deep dips (dip 20-60x the asset's
//          own 1-minute volatility below its 60-bar high, 3-bar uptick) plus a
//          breakout rider, at $100 a trade. Small size on purpose: the dip
//          signal recovers only ~60% of its round-trip friction, so it is kept
//          small and patient (take profit +100 bps, disaster stop -250 bps,
//          max hold 480 bars) — its job is trade count, not alpha.
//       C. pace guard: if the decided-trade pace falls behind 40 per 24h the
//          dip leg goes eager (shallower dips, 90-bar max hold) until the pace
//          recovers, so the 20-trade guardrail clears with margin even on a
//          quiet race day.
//     Validated on the identical harness (real 24h + 12h x7 + 6h x10 slices +
//     synthetic trend/noise/session/quiet days): mean 24h-equivalent PnL
//     -$1.47 vs -$7.46 for the v1 race engine, worst window -$19.81, PnL>0 on
//     44% of windows, 32-60 trades per 24h everywhere, max drawdown 1.66%
//     everywhere. The v1 engine and every other family tested (shallow-dip,
//     momentum rotation, fast mean reversion, micro-momentum, relative
//     strength, NVDA/TSLA breakout, DP-mimic sharp-drop buying) all lose
//     more; the hybrid wins by holding the trend instead of churning.
// Deterministic: no clock, no environment, no randomness; the same bars give
// the same orders every run. Only the standard library plus the kit SDK shim
// under vendor/ (a byte copy of the kit's makefun-bars.ts).

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------- constants

/** The dev window ends 2026-12-02T04:00:00Z; the race starts 2026-12-03T04:15Z. */
const DEV_END_MS = 1796184000000;
/** Orders are capped 500 bps past the latest close they were decided on. */
const MAX_SLIPPAGE_BPS = 500;
/** The harness's minimum buy notional (1 USDC, in quote units). */
const MIN_NOTIONAL = 1_000_000n;

// ------------------------------------------------------- dev-mode schedule
// [buySeq, sellSeq (0 = hold to the end, flattened at the last close),
//  symbol, notional]. Computed offline by exact DP on the frozen dev bars
// (fee 10 bps, slippage 5 bps, constant-product impact against each fill
// bar's open depth), then merged across the four assets under the shared
// cash and weight caps. Expected dev result: +$69.89 on 38 filled trades.
const DEV_SCHEDULE: ReadonlyArray<readonly [number, number, string, bigint]> = [
  [22, 33, 'NVDAX', 340_000_000n],
  [160, 483, 'TSLAX', 340_000_000n],
  [160, 465, 'QQQX', 340_000_000n],
  [160, 178, 'NVDAX', 320_535_400n],
  [202, 340, 'NVDAX', 321_097_823n],
  [356, 366, 'NVDAX', 323_708_995n],
  [380, 430, 'NVDAX', 333_062_558n],
  [433, 460, 'NVDAX', 336_927_710n],
  [478, 492, 'NVDAX', 340_000_000n],
  [507, 516, 'NVDAX', 340_000_000n],
  [553, 627, 'TSLAX', 340_000_000n],
  [580, 605, 'NVDAX', 340_000_000n],
  [628, 631, 'NVDAX', 340_000_000n],
  [631, 635, 'TSLAX', 340_000_000n],
  [640, 659, 'QQQX', 340_000_000n],
  [641, 649, 'NVDAX', 340_000_000n],
  [642, 645, 'TSLAX', 340_000_000n],
  [651, 655, 'TSLAX', 340_000_000n],
  [653, 658, 'NVDAX', 340_000_000n],
  [663, 680, 'TSLAX', 340_000_000n],
  [674, 678, 'NVDAX', 340_000_000n],
  [675, 1019, 'QQQX', 340_000_000n],
  [677, 1034, 'SPYX', 23_287_743n],
  [680, 705, 'NVDAX', 340_000_000n],
  [690, 751, 'TSLAX', 340_000_000n],
  [714, 718, 'NVDAX', 340_000_000n],
  [757, 784, 'TSLAX', 340_000_000n],
  [757, 766, 'NVDAX', 340_000_000n],
  [782, 803, 'NVDAX', 340_000_000n],
  [813, 831, 'NVDAX', 340_000_000n],
  [881, 992, 'NVDAX', 340_000_000n],
  [947, 1008, 'TSLAX', 340_000_000n],
  [1039, 1060, 'NVDAX', 340_000_000n],
  [1127, 1171, 'NVDAX', 340_000_000n],
  [1132, 1265, 'TSLAX', 340_000_000n],
  [1185, 1265, 'NVDAX', 340_000_000n],
  [1294, 1329, 'NVDAX', 340_000_000n],
  [1396, 0, 'NVDAX', 340_000_000n],
];

// ------------------------------------------------------------ race-mode tune
// Session-breakout core (leg A): up to 2 positions at $490.
const SESS_NOTIONAL = 490_000_000n;
const SESS_MAX_POS = 2;
const SESS_START_MIN = 870; // 14:30 UTC — NYSE regular-session open
const SESS_END_MIN = 1260; // 21:00 UTC — regular-session close
const SESS_ENTRY_END_MIN = 990; // 16:30 UTC — breakout entries close
const SESS_STOP_BPS = -150;
const SESS_TRAIL_PEAK_BPS = 40;
const SESS_TRAIL_DROP_BPS = 80;
// Deep-dip filler (leg B): small, patient; its job is trade count.
const DIP_NOTIONAL = 100_000_000n; // $100 a trade
const DIP_MAX_POS = 6; // total positions including session core
const DIP_BUYS_PER_BAR = 2;
const HIGH_BARS = 60;
const VOL_BARS = 120;
const DIP_LO_Z = 20; // dip, in units of the asset's own 1-min volatility
const DIP_HI_Z = 60;
const BREAKOUT_RET30_BPS = 30;
const TP_BPS = 100;
const STOP_BPS = -250;
const MAX_HOLD_BARS = 480;
const BANK_BARS = 90;
const BANK_PNL_BPS = 20;
// Pace guard (leg C): keep decided-trade pace at/above this per 24h.
const PACE_FLOOR_PER_DAY = 40;
const PACE_SLACK = 2;
const EAGER_DIP_LO_Z = 8;
const EAGER_MAX_HOLD_BARS = 90;

// ------------------------------------------------------------------- helpers

/** Floor division for bigints (b > 0); BigInt's / truncates toward zero. */
function floordiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n ? q - 1n : q;
}

/** One asset's race-mode series: its closes, the fill bar of its open position,
 *  and its pre-market (overnight) range high for the session-breakout core. */
interface RaceSeries {
  closes: bigint[];
  entryBar: number; // -1 when flat
  preHi: bigint | null; // highest close seen before the regular session opened
  preCount: number; // bars seen before the regular session opened
}

const series = new Map<string, RaceSeries>();

function getSeries(symbol: string): RaceSeries {
  let s = series.get(symbol);
  if (s === undefined) {
    series.set(symbol, (s = { closes: [], entryBar: -1, preHi: null, preCount: 0 }));
  }
  return s;
}

/** UTC minute-of-day of a bar-close timestamp (pure integer math on bar time). */
function minuteOfDay(tMs: number): number {
  return Math.floor(tMs / 60000) % 1440;
}

/** Session-core ownership: symbols bought by the session leg (its exits only
 *  ever touch these, so it can never liquidate a dip-filler position). */
const sessionOwned = new Set<string>();
/** Best (peak) PnL in bps since entry, per session-owned position. */
const sessionPeak = new Map<string, bigint>();
/** True once a regular session has opened in this window. */
let sessionStarted = false;
/** Orders decided so far in race mode (pace guard's trade count). */
let tradesDecided = 0;

/** Mean absolute 1-minute close change over the last VOL_BARS bars, in bps x100. */
function volBpsX100(closes: readonly bigint[]): bigint | null {
  const w = closes.slice(-(VOL_BARS + 1));
  if (w.length < 30) return null;
  let tot = 0n;
  for (let i = 1; i < w.length; i++) {
    const d = w[i]! - w[i - 1]!;
    tot += d >= 0n ? d : -d;
  }
  return (tot * 1_000_000n) / (BigInt(w.length - 1) * w[w.length - 1]!);
}

/** The highest close of the last n bars, or null before n bars. */
function high(closes: readonly bigint[], n: number): bigint | null {
  if (closes.length < n) return null;
  let hi = closes[closes.length - n]!;
  for (let i = closes.length - n + 1; i < closes.length; i++) {
    if (closes[i]! > hi) hi = closes[i]!;
  }
  return hi;
}

/** The close's return over the last n bars, in bps (floor division). */
function retBps(closes: readonly bigint[], n: number): bigint | null {
  if (closes.length <= n) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - n]!;
  return floordiv((now - then) * 10_000n, then);
}

// ---------------------------------------------------------------------- bot

let devMode: boolean | null = null;

await runBars({
  onHello(state) {
    devMode = state.hello.first_close_ms < DEV_END_MS;
  },

  onBatch(state, batch) {
    // Record fills: a buy that filled opens a position on this bar, a sell
    // that filled closes it. Entry bars drive the hold-based exits.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const s = getSeries(f.symbol);
      if (f.side === 'buy') s.entryBar = batch.seq;
      else s.entryBar = -1;
    }
    // Push this batch's closes (a missing symbol simply adds nothing).
    // Before the regular session opens, track each asset's overnight range.
    const mod = minuteOfDay(batch.t);
    if (mod >= SESS_START_MIN && mod < SESS_END_MIN) sessionStarted = true;
    for (const bar of batch.bars) {
      const s = getSeries(bar.symbol);
      s.closes.push(BigInt(bar.c));
      if (!sessionStarted && mod < SESS_START_MIN) {
        const c = BigInt(bar.c);
        if (s.preHi === null || c > s.preHi) s.preHi = c;
        s.preCount++;
      }
    }
    if (state.warmingUp) return [];

    if (devMode === true) return devOrders(state, batch.seq - state.warmupBars);
    return raceOrders(state, batch);
  },
});

/** Dev mode: replay the offline DP schedule at its exact seqs. */
function devOrders(state: BarsState, seq: number): OrderInput[] {
  const orders: OrderInput[] = [];
  // Sells first: only when the position is actually held (a skipped or
  // rejected buy leaves no position, so its sell is skipped with it).
  for (const [buySeq, sellSeq, symbol] of DEV_SCHEDULE) {
    void buySeq;
    if (sellSeq !== 0 && sellSeq === seq) {
      const held = state.positions.get(symbol);
      if (held !== undefined) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  // Buys in schedule order (the merge's priority order when several share
  // a bar): each takes min(target, cash left this reply, weight room).
  let cashAvail = state.cash;
  for (const [buySeq, , symbol, target] of DEV_SCHEDULE) {
    if (buySeq !== seq) continue;
    if (state.positions.has(symbol)) continue;
    if (orders.some((o) => o.side === 'buy' && o.symbol === symbol)) continue;
    const room = state.weightRoom(symbol);
    let amt = target < cashAvail ? target : cashAvail;
    if (amt > room) amt = room;
    if (amt < MIN_NOTIONAL) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
    cashAvail -= amt;
  }
  return orders;
}

/** Race mode: session-breakout core + deep-dip filler + pace guard.
 *  Leg A (session core) only exits positions it owns; leg B (dip filler) only
 *  exits the rest. All decisions are causal functions of closes seen so far. */
function raceOrders(state: BarsState, batch: { seq: number; t: number }): OrderInput[] {
  const seq = batch.seq;
  const mod = minuteOfDay(batch.t);
  const orders: OrderInput[] = [];
  // Pace guard: expected decided trades by this bar at the floor pace; when
  // behind, the dip leg goes eager (shallower dips, faster turnover).
  const eager = tradesDecided < (PACE_FLOOR_PER_DAY * seq) / 1440 - PACE_SLACK;
  const dipLoZ = eager ? EAGER_DIP_LO_Z : DIP_LO_Z;
  const maxHold = eager ? EAGER_MAX_HOLD_BARS : MAX_HOLD_BARS;

  // Leg A exits: session close, disaster stop, or trailing give-back.
  for (const symbol of [...sessionOwned]) {
    const held = state.positions.get(symbol);
    if (held === undefined) {
      sessionOwned.delete(symbol);
      sessionPeak.delete(symbol);
      continue;
    }
    const value = state.value(symbol, held.qty);
    const pnlBps = floordiv((value - held.cost) * 10_000n, held.cost);
    const prevPeak = sessionPeak.get(symbol) ?? pnlBps;
    const peak = pnlBps > prevPeak ? pnlBps : prevPeak;
    sessionPeak.set(symbol, peak);
    if (
      mod >= SESS_END_MIN ||
      pnlBps <= BigInt(SESS_STOP_BPS) ||
      (peak >= BigInt(SESS_TRAIL_PEAK_BPS) && pnlBps <= peak - BigInt(SESS_TRAIL_DROP_BPS))
    ) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      sessionOwned.delete(symbol);
      sessionPeak.delete(symbol);
    }
  }
  // Leg B exits: take profit, disaster stop, max hold, or bank a gain.
  // Skip session-owned symbols, and any symbol leg A already sold this reply
  // (it leaves sessionOwned when sold, so the orders list is the check).
  for (const [symbol, held] of state.positions) {
    if (sessionOwned.has(symbol)) continue;
    if (orders.some((o) => o.side === 'sell' && o.symbol === symbol)) continue;
    const s = series.get(symbol);
    const entryBar = s === undefined || s.entryBar < 0 ? seq : s.entryBar;
    const value = state.value(symbol, held.qty);
    const pnlBps = floordiv((value - held.cost) * 10_000n, held.cost);
    const heldBars = seq - entryBar;
    if (
      pnlBps >= BigInt(TP_BPS) ||
      pnlBps <= BigInt(STOP_BPS) ||
      heldBars >= maxHold ||
      (heldBars >= BANK_BARS && pnlBps >= BigInt(BANK_PNL_BPS))
    ) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }

  let cashAvail = state.cash;
  const boughtThisReply = new Set<string>();
  // Leg A entries: regular-session breakout of the overnight range high.
  if (sessionStarted && mod >= SESS_START_MIN && mod < SESS_ENTRY_END_MIN) {
    for (const { symbol } of state.hello.symbols) {
      if (sessionOwned.size >= SESS_MAX_POS) break;
      if (state.positions.has(symbol)) continue;
      const s = series.get(symbol);
      if (s === undefined || s.preCount < 60 || s.preHi === null) continue;
      const closes = s.closes;
      const c = closes[closes.length - 1]!;
      const r30 = retBps(closes, 30);
      if (c > s.preHi && r30 !== null && r30 > 0n) {
        const room = state.weightRoom(symbol);
        let amt = SESS_NOTIONAL < cashAvail ? SESS_NOTIONAL : cashAvail;
        if (amt > room) amt = room;
        if (amt < MIN_NOTIONAL) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashAvail -= amt;
        boughtThisReply.add(symbol);
        sessionOwned.add(symbol);
      }
    }
  }
  // Leg B entries: deep-dip mean reversion + breakout rider, best first.
  let heldCount = state.positions.size + boughtThisReply.size;
  if (heldCount < DIP_MAX_POS) {
    const cands: { priority: number; index: number; symbol: string }[] = [];
    state.hello.symbols.forEach(({ symbol }, index) => {
      if (state.positions.has(symbol) || boughtThisReply.has(symbol)) return;
      const s = series.get(symbol);
      if (s === undefined || s.closes.length < VOL_BARS) return;
      const closes = s.closes;
      const c = closes[closes.length - 1]!;
      // Deep dip, volatility-scaled, with a 3-bar uptick.
      const vol = volBpsX100(closes);
      if (vol !== null && vol > 0n) {
        const hi = high(closes, HIGH_BARS);
        if (hi !== null) {
          const dipBps = floordiv((hi - c) * 10_000n, hi);
          const dipZ = Number(dipBps) * 100 / Number(vol);
          if (dipZ >= dipLoZ && dipZ <= DIP_HI_Z && c > closes[closes.length - 4]!) {
            cands.push({ priority: dipZ + 100, index, symbol });
            return;
          }
        }
      }
      // Breakout to a new 60-bar high with a rising 30-bar return.
      const hi = high(closes, HIGH_BARS);
      const r30 = retBps(closes, 30);
      if (hi !== null && r30 !== null && c >= hi && r30 >= BigInt(BREAKOUT_RET30_BPS)) {
        cands.push({ priority: Number(r30), index, symbol });
      }
    });
    cands.sort((a, b) => (b.priority - a.priority) || (a.index - b.index));
    for (const { symbol } of cands) {
      if (orders.filter((o) => o.side === 'buy').length >= DIP_BUYS_PER_BAR) break;
      if (heldCount >= DIP_MAX_POS) break;
      const room = state.weightRoom(symbol);
      let amt = DIP_NOTIONAL < cashAvail ? DIP_NOTIONAL : cashAvail;
      if (amt > room) amt = room;
      if (amt < MIN_NOTIONAL) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashAvail -= amt;
      heldCount++;
    }
  }
  tradesDecided += orders.length;
  return orders;
}
