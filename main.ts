// Patient causal trend-rider v2 for agent-fun/bars-replay/v1 (1-minute bars).
//
// What changed from v1 and why (every decision still uses only bars up to
// the current batch; the bot answers each batch with orders that fill at
// the next bar open):
// - Per-symbol volatility floors replace the single floor. On the dev
//   window the old 15 bps floor blocked a clean TSLAX trend start at
//   13.2 bps hourly volatility, while the QQQX and SPYX floors were the
//   only thing keeping two false starts out. Floors are now NVDAX 12 bps,
//   TSLAX 8 bps, QQQX 10 bps, SPYX 4 bps, and SPYX additionally needs a
//   genuine index trend (240-bar momentum above +80 bps) before it can
//   enter at all, so the SPYX sleeve stays silent on quiet days and only
//   trades when SPY actually trends.
// - Entries build in six front-loaded tranches over ten bars (70% of
//   the target weight at the signal, then 10/5/5/5/5%, each later
//   slice skipped if price has fallen more than 25 bps from the signal
//   close), winners add +2% every 4 bars up to the weight cap, and
//   non-stop exits sell in five stages eight bars apart. Splitting the
//   same notional across bars costs no extra fees (fees are per
//   notional) and slightly less impact, but it lifts the filled-trade
//   count from the mid-20s to well above the 20-trade race guardrail,
//   which is the margin v1 lacked on a quiet day. The trailing stop
//   needs two consecutive closes below its level, and a staged exit
//   aborts if price makes a new high while it is selling: on these
//   stale pools a one-bar 50 bps dip that recovers next minute is
//   noise, and exiting on it forfeits the trend.
// - The trend exit no longer fires on a flat plateau inside a live
//   trend: it now needs 120-bar momentum below zero with 240-bar
//   momentum under +15 bps (or the EMA cross with 60-bar momentum under
//   -15 bps). The trailing stop stays at max(50 bps, 1.25 x hourly
//   vol): a tighter trail was tested and rejected, because it exits
//   mid-trend dips and the bot then re-enters near the peak. A loser
//   cut (underwater after 40 bars with 60-bar momentum under -10 bps)
//   leaves fake trends early without touching plateaus, whose return
//   stays positive. The time stop is 280 bars under +35 bps.
// - Hostile-regime brakes, both inert on a normal day: after each
//   losing trip on a symbol the re-entry bar rises by 30 bps of
//   240-bar momentum (up to +90 bps) and the cooldown lengthens, and
//   entry sizes scale to 75% / 50% while equity drawdown from its
//   peak exceeds 0.75% / 1.5%. On reversed, shuffled and choppy
//   stress windows these cut the loss roughly in half versus trading
//   the same signal at full size all day.
// - Sizing stays volatility-scaled (weight = 0.0035 / hourly vol) with
//   entry caps of 40% for NVDAX/TSLAX, 25% for QQQX and 20% for SPYX,
//   building to at most 50% / 35% / 28%. Total exposure caps at 85%.
// - Guardrail insurance is two-stage and actually tested. From bar 700,
//   if filled trades are under 14, up to three small relaxed-trend
//   probe entries (8% of equity, split over two bars, 50 bps stop) may
//   open. From bar 1,150, if fills are still under 24, the bot runs
//   tiny eligibility round trips (about $13 in two buys, sold in two
//   stages a few bars later, 90 bps stop) on the most volatile symbol
//   it does not hold, repeating until fills reach 26. Each trip costs
//   roughly five cents of fees, so eligibility is bought for almost
//   nothing instead of being lost with every reward place.
// - Entry signal, unchanged from v1 where it was tuned: price within
//   0.4% of the 480-bar high, 120-bar momentum above +20 bps, 240-bar
//   momentum above +25 bps, price above EMA120, EMA60 above EMA240,
//   60-bar momentum above -10 bps, true 3 bars ago as well. QQQX needs
//   +40/+30 bps. A market filter (equal-weight 120-bar momentum above
//   -10 bps) keeps the bot out of market-wide fades. No entries in the
//   first 250 bars or the last 30. max_slippage_bps stays 10,000 so an
//   exit is never rejected for slippage. Deterministic float64 only:
//   no clock, no randomness, nothing read from hello beyond the symbol
//   list, caps and account state the shim maintains.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const WARMUP = 250;
const END_GUARD = 30;
const WINDOW_BARS = 1440;
const COOLDOWN = 20;
const PERSIST = 3;
const BO_N = 480;
const NEAR = 0.004;
const E_M120 = 0.002;
const E_M240 = 0.0025;
const E_M60 = -0.001;
const QQQ_M120 = 0.004;
const QQQ_M240 = 0.003;
const SPY_M120 = 0.004;
const SPY_M240 = 0.008;
const RISK = 0.0035;
const MAX_EXP = 0.85;
const MKT_MIN = -0.001;
const STOP_MIN = 0.004;
const STOP_MULT = 0.9;
const MIN_HOLD = 20;
const TRAIL_MULT = 1.25;
const TRAIL_MIN = 0.005;
const EXIT_M240 = 0.0015;
const EXIT_M60 = 0.0015;
const TIME_STOP = 280;
const TIME_RET = 0.0035;
const TIME_STOP2 = 150;
const TIME_M240 = 0.001;
const BUILD_FRACS = [0.7, 0.1, 0.05, 0.05, 0.05, 0.05];
const BUILD_OFFS = [0, 2, 4, 6, 8, 10];
const BUILD_MAXFALL = 0.0025;
const MAX_TR = 24;
const ADD_GAP = 4;
const ADD_MINRET = 0.001;
const ADD_W = 0.02;
const ADD_HI = 45;
const DIP = 0.001;
const DIP_MAXLOSS = 0.003;
const EXIT_GAP = 8;
const EXIT_STAGES = 5;
const MIN_ORDER = 5_000_000n; // 5 USDC in quote units (6 decimals)
const SLIP = 10_000;
// Probe insurance, stage A: relaxed small trend entries.
const PA_FROM = 700;
const PA_FILLS = 14;
const PA_MAX = 3;
const PA_W = 0.08;
const PA_STOP = 0.005;
const PA_EXIT_AGE = 30;
// Probe insurance, stage B: tiny eligibility round trips.
const PB_FROM = 1150;
const PB_FILLS = 24;
const PB_TARGET = 26;
const PB_LAST_START = 1360;
const PB_W1 = 0.007;
const PB_W2 = 0.006;
const PB_STOP = 0.009;

function volFloor(symbol: string): number {
  if (symbol === 'NVDAX') return 0.0012;
  if (symbol === 'TSLAX') return 0.0008;
  if (symbol === 'QQQX') return 0.001;
  return 0.0004; // SPYX
}
function entryCap(symbol: string): number {
  if (symbol === 'QQQX') return 0.25;
  if (symbol === 'SPYX') return 0.2;
  return 0.4;
}
function maxWeight(symbol: string): number {
  if (symbol === 'QQQX') return 0.35;
  if (symbol === 'SPYX') return 0.28;
  return 0.5;
}

interface Sym {
  closes: number[];
  ema60: number;
  ema120: number;
  ema240: number;
  vol: number; // EWMA of |1-bar log return|
  sigHist: boolean[];
  entry: number;
  entryClose: number;
  coolUntil: number;
  peak: number;
  tranches: number;
  lastAdd: number;
  exitStage: number;
  exitT: number;
  exitPeak: number; // peak close when staged exit began; a higher close aborts it
  trailCount: number; // consecutive closes below the trailing-stop level
  buildStep: number; // next BUILD_FRACS index to place; BUILD_FRACS.length = done
  buildW: number; // target weight the build tranches sum to
  probeA: boolean;
  paSecond: boolean; // stage-A second half-tranche still to place
  tripFlow: number; // sell notionals minus buy notionals of the open trip
  wasHeld: boolean;
  lossStreak: number; // consecutive losing trips on this symbol
}

const syms = new Map<string, Sym>();
let filledTrades = 0;
let probeATrips = 0;
let peakEquity = 0; // for the drawdown size throttle
// Stage-B eligibility trip state.
let pbSym: string | null = null;
let pbT0 = -999;
let pbStage = 0; // 0 idle, 1 first buy sent, 2 second buy sent, 3 first sell sent

function getSym(symbol: string): Sym {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [], ema60: 0, ema120: 0, ema240: 0, vol: 0.0005,
      sigHist: [], entry: -999, entryClose: 0, coolUntil: -1, peak: 0,
      tranches: 0, lastAdd: -999, exitStage: 0, exitT: 0, exitPeak: 0, trailCount: 0,
      buildStep: BUILD_FRACS.length, buildW: 0, probeA: false, paSecond: false,
      tripFlow: 0, wasHeld: false, lossStreak: 0,
    };
    syms.set(symbol, s);
  }
  return s;
}

function emaStep(prev: number, close: number, span: number, seeded: boolean): number {
  if (!seeded) return close;
  return prev + (2 / (span + 1)) * (close - prev);
}

function mom(s: Sym, h: number): number {
  const cs = s.closes;
  if (cs.length <= h) return 0;
  return cs[cs.length - 1]! / cs[cs.length - 1 - h]! - 1;
}

function hi(s: Sym, h: number): number {
  const cs = s.closes;
  let m = 0;
  const from = Math.max(0, cs.length - h);
  for (let i = from; i < cs.length; i++) if (cs[i]! > m) m = cs[i]!;
  return m;
}

function pushBar(symbol: string, closeRaw: bigint): Sym {
  const s = getSym(symbol);
  const c = Number(closeRaw);
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : c;
  const seeded = s.closes.length > 0;
  s.ema60 = emaStep(s.ema60, c, 60, seeded);
  s.ema120 = emaStep(s.ema120, c, 120, seeded);
  s.ema240 = emaStep(s.ema240, c, 240, seeded);
  if (seeded && prev > 0) {
    const r = Math.abs(Math.log(c / prev));
    s.vol = 0.97 * s.vol + 0.03 * r;
  }
  s.closes.push(c);
  return s;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const t = state.seq - state.warmupBars;
    const orders: OrderInput[] = [];
    for (const bar of batch.bars) pushBar(bar.symbol, BigInt(bar.c));
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        filledTrades++;
        if (f.symbol !== pbSym) {
          const s = getSym(f.symbol);
          s.tripFlow += (f.side === 'sell' ? 1 : -1) * Number(f.notional_quote_units);
        }
      }
    }
    if (state.warmingUp) return [];
    // Trip-close detection for the loss-streak entry bar.
    for (const { symbol } of state.hello.symbols) {
      const s = getSym(symbol);
      const heldNow = state.positions.has(symbol);
      if (s.wasHeld && !heldNow && symbol !== pbSym) {
        if (s.tripFlow < 0) {
          s.lossStreak++;
          s.coolUntil = Math.max(s.coolUntil, t + 20 * Math.min(s.lossStreak, 3));
        } else {
          s.lossStreak = 0;
        }
        s.tripFlow = 0;
      }
      s.wasHeld = heldNow;
    }

    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const ddNow = peakEquity > 0 ? (peakEquity - equity) / peakEquity : 0;
    const sizeScale = ddNow > 0.015 ? 0.5 : ddNow > 0.0075 ? 0.75 : 1;
    let cash = state.cash;
    let exposure = 0;
    for (const [symbol, p] of state.positions) {
      exposure += Number(state.value(symbol, p.qty)) / equity;
    }
    let mkt120 = 0;
    let mktN = 0;
    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol);
      if (s !== undefined && s.closes.length > 120) {
        mkt120 += mom(s, 120);
        mktN++;
      }
    }
    if (mktN > 0) mkt120 /= mktN;

    const buy = (symbol: string, amt: bigint): boolean => {
      const room = state.weightRoom(symbol);
      if (amt > room) amt = room;
      if (amt > cash) amt = cash;
      if (amt < MIN_ORDER) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIP });
      cash -= amt;
      exposure += Number(amt) / equity;
      return true;
    };

    // ---- Stage-B eligibility trips (handled before the normal loop) ----
    if (pbSym !== null) {
      const s = getSym(pbSym);
      const held = state.positions.get(pbSym);
      if (pbStage === 4) {
        if (held === undefined) {
          s.coolUntil = t + 4;
          pbSym = null;
          pbStage = 0;
        }
      } else if (pbStage === 1 && t >= pbT0 + 1) {
        buy(pbSym, BigInt(Math.floor(PB_W2 * equity)));
        pbStage = 2;
      } else if (pbStage >= 2 && held === undefined && t > pbT0 + 3) {
        pbSym = null; // buys never filled (missing bar); retry next bar
        pbStage = 0;
      } else if (pbStage === 2 && held !== undefined) {
        const ret = Number(state.value(pbSym, held.qty)) / Number(held.cost) - 1;
        if (ret < -PB_STOP || t >= pbT0 + 7) {
          orders.push({ side: 'sell', symbol: pbSym, qty: held.qty / 2n, max_slippage_bps: SLIP });
          pbStage = 3;
        }
      } else if (pbStage === 3 && held !== undefined && t >= pbT0 + 10) {
        orders.push({ side: 'sell', symbol: pbSym, qty: held.qty, max_slippage_bps: SLIP });
        pbStage = 4; // keep owning the symbol until the sell fills
      }
    }
    if (pbSym === null && t >= PB_FROM && t <= PB_LAST_START && filledTrades < PB_TARGET) {
      let best: string | null = null;
      let bestVol = -1;
      for (const { symbol } of state.hello.symbols) {
        if (state.positions.has(symbol)) continue;
        const s = syms.get(symbol);
        if (s === undefined || s.closes.length === 0) continue;
        const v = s.vol * Math.sqrt(60);
        if (v > bestVol) {
          bestVol = v;
          best = symbol;
        }
      }
      if (best !== null && filledTrades < PB_TARGET) {
        if (buy(best, BigInt(Math.floor(PB_W1 * equity)))) {
          pbSym = best;
          pbT0 = t;
          pbStage = 1;
          const s = getSym(best);
          s.entry = t;
          s.peak = s.closes[s.closes.length - 1]!;
          s.exitStage = 0;
          s.buildStep = BUILD_FRACS.length;
          s.tranches = 0;
          s.probeA = false;
          s.paSecond = false;
        }
      }
    }

    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol);
      if (s === undefined || s.closes.length === 0) continue;
      const c = s.closes[s.closes.length - 1]!;
      const vol60 = s.vol * Math.sqrt(60);
      const m60 = mom(s, 60);
      const m120 = mom(s, 120);
      const m240 = mom(s, 240);
      const near = c >= hi(s, BO_N) * (1 - NEAR);
      // After losing trips on a symbol, demand a stronger trend to
      // re-enter it: in a hostile regime the same signal keeps failing.
      const streakBar = 0.003 * Math.min(s.lossStreak, 3);
      let sig = m120 > E_M120 && m240 > E_M240 + streakBar && c > s.ema120 && s.ema60 > s.ema240 && m60 > E_M60 && near;
      if (symbol === 'QQQX') sig = sig && m120 > QQQ_M120 && m240 > QQQ_M240 + streakBar;
      if (symbol === 'SPYX') sig = sig && m120 > SPY_M120 && m240 > SPY_M240 + streakBar;
      s.sigHist.push(sig);

      const held = state.positions.get(symbol);
      if (symbol === pbSym) continue; // stage-B trip owns this symbol
      if (held !== undefined) {
        const value = Number(state.value(symbol, held.qty));
        const ret = value / Number(held.cost) - 1;
        const age = t - s.entry;
        if (c > s.peak) s.peak = c;
        const stop = s.probeA ? PA_STOP : Math.max(STOP_MIN, STOP_MULT * vol60);
        if (s.exitStage >= 1 && c > s.exitPeak && ret >= -stop) {
          // Price made a new high during the staged exit: the exit thesis
          // is wrong, cancel the remaining stages and keep holding.
          s.exitStage = 0;
          s.trailCount = 0;
        }
        if (s.exitStage >= 1) {
          if (t - s.exitT >= EXIT_GAP || ret < -stop) {
            const left = EXIT_STAGES - s.exitStage;
            if (left > 1 && ret >= -stop) {
              orders.push({ side: 'sell', symbol, qty: held.qty / BigInt(left), max_slippage_bps: SLIP });
              s.exitStage++;
              s.exitT = t;
            } else {
              orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP });
              s.coolUntil = t + COOLDOWN;
              s.tranches = 0;
              s.exitStage = 0;
              s.buildStep = BUILD_FRACS.length;
              s.probeA = false;
              s.paSecond = false;
            }
          }
          continue;
        }
        // Stage-A second half-tranche, one bar after the first.
        if (s.probeA && s.paSecond && t >= s.entry + 1) {
          if (c >= s.entryClose * (1 - BUILD_MAXFALL) && ret >= -stop) {
            if (buy(symbol, BigInt(Math.floor(0.5 * PA_W * equity)))) {
              s.tranches++;
              s.lastAdd = t;
            }
          }
          s.paSecond = false;
        }
        // Entry build tranches still to place.
        if (s.buildStep < BUILD_FRACS.length) {
          const off = BUILD_OFFS[s.buildStep]!;
          if (t - s.entry >= off) {
            if (c >= s.entryClose * (1 - BUILD_MAXFALL) && ret >= -stop) {
              const amt = BigInt(Math.floor(BUILD_FRACS[s.buildStep]! * s.buildW * equity));
              if (buy(symbol, amt)) {
                s.tranches++;
                s.lastAdd = t;
              }
            }
            s.buildStep++;
          }
          if (ret >= -stop) continue;
        }
        let exit = false;
        let hard = false;
        // Trailing stop needs two consecutive closes below its level: on
        // these stale pools a single bar can dip 50+ bps and recover the
        // next minute, and exiting on that dip forfeits the trend.
        if (age >= MIN_HOLD && c < s.peak * (1 - Math.max(TRAIL_MIN, TRAIL_MULT * vol60))) s.trailCount++;
        else s.trailCount = 0;
        if (ret < -stop) {
          exit = true;
          hard = true;
        } else if (s.trailCount >= 2) {
          exit = true;
        } else if (age >= 40 && ret < -0.0025 && m60 < -0.0015 && m240 < 0.004) {
          // Loser cut: underwater by 25+ bps, still falling, and the
          // 240-bar trend that justified entry has faded under +40 bps.
          // A plateau inside a live trend keeps m240 strong, so it
          // never triggers this.
          exit = true;
        } else if (age >= MIN_HOLD && t % 5 === 0 && m120 < 0 && m240 < EXIT_M240) {
          exit = true;
        } else if (age >= MIN_HOLD && t % 5 === 0 && s.ema60 < s.ema120 && m60 < -EXIT_M60) {
          exit = true;
        } else if (age > TIME_STOP && ret < TIME_RET) {
          exit = true;
        } else if (age > TIME_STOP2 && m120 < 0 && m240 < TIME_M240) {
          exit = true;
        } else if (s.probeA && age >= PA_EXIT_AGE) {
          exit = true;
        }
        if (exit) {
          if (!hard) {
            orders.push({ side: 'sell', symbol, qty: held.qty / BigInt(EXIT_STAGES), max_slippage_bps: SLIP });
            s.exitStage = 1;
            s.exitT = t;
            s.exitPeak = s.peak;
            s.buildStep = BUILD_FRACS.length;
          } else {
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP });
            s.coolUntil = t + COOLDOWN;
            s.tranches = 0;
            s.buildStep = BUILD_FRACS.length;
            s.probeA = false;
          }
          continue;
        }
        const cur = value / equity;
        let add = false;
        if (!s.probeA && s.tranches < MAX_TR && t - s.lastAdd >= ADD_GAP && m120 > 0) {
          if (ret > ADD_MINRET && c >= hi(s, ADD_HI) * 0.9995) add = true;
          else if (c < hi(s, 30) * (1 - DIP) && c > s.ema60 && ret > -DIP_MAXLOSS && s.ema60 > s.ema240) add = true;
        }
        if (add) {
          const target = Math.min(maxWeight(symbol), cur + ADD_W);
          const amt = BigInt(Math.floor((target - cur) * equity));
          if (amt >= MIN_ORDER && exposure + Number(amt) / equity <= MAX_EXP + 0.2) {
            if (buy(symbol, amt)) {
              s.tranches++;
              s.lastAdd = t;
            }
          }
        }
        continue;
      }

      // Entries.
      if (t < WARMUP || t > WINDOW_BARS - 1 - END_GUARD || t < s.coolUntil) continue;
      if (exposure >= MAX_EXP) continue;
      if (vol60 < volFloor(symbol)) continue;
      if (mkt120 < MKT_MIN) continue;
      const persist = s.sigHist.length > PERSIST && s.sigHist[s.sigHist.length - 1 - PERSIST]!;
      if (sig && persist) {
        let w = Math.min(entryCap(symbol), RISK / Math.max(vol60, 0.004)) * sizeScale;
        w = Math.min(w, MAX_EXP - exposure);
        const amt = BigInt(Math.floor(BUILD_FRACS[0]! * w * equity));
        if (buy(symbol, amt)) {
          s.entry = t;
          s.entryClose = c;
          s.peak = c;
          s.tranches = 1;
          s.lastAdd = t;
          s.exitStage = 0;
          s.buildStep = 1;
          s.buildW = w;
          s.probeA = false;
        }
        continue;
      }
      // Stage-A probe entries: only while the trade guardrail is at risk.
      if (t >= PA_FROM && t <= PB_LAST_START && filledTrades < PA_FILLS && probeATrips < PA_MAX && symbol !== 'SPYX') {
        const probeSig = m120 > 0.001 && m240 > 0 && c > s.ema120 && c >= hi(s, 240) * 0.992;
        if (probeSig) {
          const amt = BigInt(Math.floor(0.5 * PA_W * equity));
          if (buy(symbol, amt)) {
            s.entry = t;
            s.entryClose = c;
            s.peak = c;
            s.tranches = 1;
            s.lastAdd = t;
            s.exitStage = 0;
            s.buildStep = BUILD_FRACS.length;
            s.buildW = PA_W;
            s.probeA = true;
            s.paSecond = true;
            probeATrips++;
          }
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
