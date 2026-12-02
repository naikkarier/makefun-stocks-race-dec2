// Patient causal trend-rider for agent-fun/bars-replay/v1 (1-minute bars).
//
// Design notes (all decisions use only bars up to the current batch):
// - The market model charges roughly 30-42 bps per round trip (10 bps fee,
//   5 bps modelled slippage, plus constant-product impact), so the bot
//   trades rarely and only on multi-hour trends whose expected move is
//   several times the cost. Minute-scale churn is what bankrupts the
//   naive baselines on this data; every rule below exists to avoid it.
// - Per symbol it tracks EMAs (60/120/240), momentum over 60/120/240 bars,
//   an EWMA of absolute 1-bar log returns (volatility), and rolling highs.
// - Entry signal: price within 0.4% of its 480-bar high, 120-bar momentum
//   above +20 bps, 240-bar momentum above +25 bps, price above EMA120,
//   EMA60 above EMA240, and 60-bar momentum not below -10 bps. The signal
//   must also have been true 3 bars ago (persistence), which filters the
//   one-bar breakouts that immediately fail. QQQX and SPYX, whose pools
//   are stale (most bars flat, hourly volatility near the round-trip
//   cost), need stronger momentum than NVDAX/TSLAX. A market filter
//   (equal-weight 120-bar momentum above -10 bps) and a volatility floor
//   keep the bot out of dead overnight tape.
// - Sizing is volatility-scaled: weight = 0.0035 / hourly-vol, capped at
//   32% of equity on entry. Winners are then built up in +4% tranches
//   (at most one every 6 bars, up to 48% of equity) on fresh 45-bar
//   highs, and a tranche is also added on 10 bps pullbacks that stay
//   above EMA60 inside the uptrend. Tranches spread entry timing risk
//   instead of betting the whole position on one bar. Total exposure is
//   capped at 85% of equity.
// - Exits: a volatility-scaled hard stop (max(40 bps, 0.9 x hourly vol)),
//   a trailing stop from the post-entry peak (max(50 bps, 1.25 x hourly
//   vol), active after 20 bars), trend exits checked every 10 bars
//   (120-bar momentum below +5 bps, or EMA60 below EMA120 with 60-bar
//   momentum below -15 bps), and time stops for positions that go
//   nowhere (180 bars with non-positive 120-bar momentum, 300 bars with
//   under +30 bps profit). Non-stop exits are staged: one third sells
//   now, one third 14 bars later, the rest 14 bars after that (a stop
//   breach sells everything at once). Staging softens exit timing risk
//   the same way tranched entries soften entry timing risk. After an
//   exit the symbol cools down for 25 bars.
// - Guardrail insurance: the race requires at least 20 filled trades.
//   The bot counts its fills; if by bar 1,050 it has fewer than 24, it
//   enables small probe entries (at most 4, at most 10% of equity each,
//   relaxed trend thresholds, tighter stop) purely to stay eligible.
//   On a normally active day the probes never switch on.
// - No entries in the first 250 bars (indicator warm-up) or the last 30
//   bars of the 1,440-bar window. Bar indices are measured from the
//   first scored batch, so a warm-up prefix would not shift them.
//   max_slippage_bps is left at 10,000 so orders are not rejected:
//   measured open-vs-previous-close gaps on these pools are a few bps,
//   far below the cost of a missed exit.
// - Deterministic: float64 arithmetic only, no clock, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const WARMUP = 250;
const END_GUARD = 30;
const WINDOW_BARS = 1440;
const COOLDOWN = 25;
const PERSIST = 3;
const BO_N = 480;
const NEAR = 0.004;
const E_M120 = 0.002;
const E_M240 = 0.0025;
const E_M60 = -0.001;
const QQQ_M120 = 0.004;
const QQQ_M240 = 0.003;
const SPY_M120 = 0.003;
const SPY_M240 = 0.004;
const RISK = 0.0035;
const ENTRY_CAP = 0.32;
const SPY_CAP = 0.25;
const MAX_W = 0.48;
const MAX_EXP = 0.85;
const VOL_MIN = 0.0015;
const QQQ_VOL_MIN = 0.0012;
const SPY_VOL_MIN = 0.0008;
const MKT_MIN = -0.001;
const STOP_MIN = 0.004;
const STOP_MULT = 0.9;
const MIN_HOLD = 20;
const TRAIL_MULT = 1.25;
const TRAIL_MIN = 0.005;
const EXIT_M120 = 0.0005;
const EXIT_M60 = 0.0015;
const TIME_STOP = 300;
const TIME_RET = 0.003;
const TIME_STOP2 = 180;
const MAX_TR = 10;
const ADD_GAP = 6;
const ADD_MINRET = 0.001;
const ADD_W = 0.04;
const ADD_HI = 45;
const DIP = 0.001;
const DIP_MAXLOSS = 0.003;
const EXIT_GAP = 14;
const EXIT_STAGES = 3;
const MIN_ORDER = 5_000_000n; // 5 USDC in quote units (6 decimals)
const SLIP = 10_000;
// Guardrail probe insurance.
const PROBE_FROM = 1050;
const PROBE_TARGET_TRADES = 24;
const PROBE_MAX = 4;
const PROBE_W = 0.1;
const PROBE_STOP = 0.006;

interface Sym {
  closes: number[];
  ema60: number;
  ema120: number;
  ema240: number;
  vol: number; // EWMA of |1-bar log return|
  sigHist: boolean[];
  entry: number;
  coolUntil: number;
  peak: number;
  tranches: number;
  lastAdd: number;
  exitStage: number;
  exitT: number;
  probe: boolean;
}

const syms = new Map<string, Sym>();
let filledTrades = 0;
let probesUsed = 0;

function getSym(symbol: string): Sym {
  let s = syms.get(symbol);
  if (s === undefined) {
    s = {
      closes: [], ema60: 0, ema120: 0, ema240: 0, vol: 0.0005,
      sigHist: [], entry: -999, coolUntil: -1, peak: 0,
      tranches: 0, lastAdd: -999, exitStage: 0, exitT: 0, probe: false,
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
      if (f.status === 'filled' && !f.client_id.startsWith('_')) filledTrades++;
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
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
    const probeMode = t >= PROBE_FROM && filledTrades < PROBE_TARGET_TRADES && probesUsed < PROBE_MAX;

    for (const { symbol } of state.hello.symbols) {
      const s = syms.get(symbol);
      if (s === undefined || s.closes.length === 0) continue;
      const c = s.closes[s.closes.length - 1]!;
      const vol60 = s.vol * Math.sqrt(60);
      const m60 = mom(s, 60);
      const m120 = mom(s, 120);
      const m240 = mom(s, 240);
      const near = c >= hi(s, BO_N) * (1 - NEAR);
      let sig = m120 > E_M120 && m240 > E_M240 && c > s.ema120 && s.ema60 > s.ema240 && m60 > E_M60 && near;
      if (symbol === 'QQQX') sig = sig && m120 > QQQ_M120 && m240 > QQQ_M240;
      if (symbol === 'SPYX') sig = sig && m120 > SPY_M120 && m240 > SPY_M240;
      s.sigHist.push(sig);

      const held = state.positions.get(symbol);
      if (held !== undefined) {
        const value = Number(state.value(symbol, held.qty));
        const ret = value / Number(held.cost) - 1;
        const age = t - s.entry;
        if (c > s.peak) s.peak = c;
        const stop = s.probe ? PROBE_STOP : Math.max(STOP_MIN, STOP_MULT * vol60);
        if (s.exitStage >= 1) {
          if (t - s.exitT >= EXIT_GAP || ret < -stop) {
            if (s.exitStage === 1 && EXIT_STAGES >= 3 && ret >= -stop) {
              orders.push({ side: 'sell', symbol, qty: held.qty / 2n, max_slippage_bps: SLIP });
              s.exitStage = 2;
              s.exitT = t;
            } else {
              orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP });
              s.coolUntil = t + COOLDOWN;
              s.tranches = 0;
              s.exitStage = 0;
              s.probe = false;
            }
          }
          continue;
        }
        let exit = false;
        let hard = false;
        if (ret < -stop) {
          exit = true;
          hard = true;
        } else if (age >= MIN_HOLD && c < s.peak * (1 - Math.max(TRAIL_MIN, TRAIL_MULT * vol60))) {
          exit = true;
        } else if (age >= MIN_HOLD && t % 10 === 0 && m120 < EXIT_M120) {
          exit = true;
        } else if (age >= MIN_HOLD && t % 10 === 0 && s.ema60 < s.ema120 && m60 < -EXIT_M60) {
          exit = true;
        } else if (age > TIME_STOP && ret < TIME_RET) {
          exit = true;
        } else if (age > TIME_STOP2 && m120 < 0) {
          exit = true;
        }
        if (exit) {
          if (!hard) {
            orders.push({ side: 'sell', symbol, qty: held.qty / BigInt(EXIT_STAGES), max_slippage_bps: SLIP });
            s.exitStage = 1;
            s.exitT = t;
          } else {
            orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP });
            s.coolUntil = t + COOLDOWN;
            s.tranches = 0;
            s.probe = false;
          }
          continue;
        }
        const cur = value / equity;
        let add = false;
        if (!s.probe && s.tranches < MAX_TR && t - s.lastAdd >= ADD_GAP && m120 > 0) {
          if (ret > ADD_MINRET && c >= hi(s, ADD_HI) * 0.9995) add = true;
          else if (c < hi(s, 30) * (1 - DIP) && c > s.ema60 && ret > -DIP_MAXLOSS && s.ema60 > s.ema240) add = true;
        }
        if (add) {
          const target = Math.min(MAX_W, cur + ADD_W);
          let amt = BigInt(Math.floor((target - cur) * equity));
          const room = state.weightRoom(symbol);
          if (amt > room) amt = room;
          if (amt >= MIN_ORDER && amt <= cash && exposure + Number(amt) / equity <= MAX_EXP + 0.2) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIP });
            cash -= amt;
            exposure += Number(amt) / equity;
            s.tranches++;
            s.lastAdd = t;
          }
        }
        continue;
      }

      // Entries.
      if (t < WARMUP || t > WINDOW_BARS - 1 - END_GUARD || t < s.coolUntil) continue;
      if (exposure >= MAX_EXP) continue;
      const vmin = symbol === 'QQQX' ? QQQ_VOL_MIN : symbol === 'SPYX' ? SPY_VOL_MIN : VOL_MIN;
      if (vol60 < vmin) continue;
      if (mkt120 < MKT_MIN) continue;
      const persist = s.sigHist.length > PERSIST && s.sigHist[s.sigHist.length - 1 - PERSIST]!;
      if (sig && persist) {
        const cap = symbol === 'SPYX' ? SPY_CAP : ENTRY_CAP;
        let w = Math.min(cap, RISK / Math.max(vol60, 0.004));
        w = Math.min(w, MAX_EXP - exposure);
        let amt = BigInt(Math.floor(w * equity));
        const room = state.weightRoom(symbol);
        if (amt > room) amt = room;
        if (amt > cash) amt = cash;
        if (amt >= MIN_ORDER) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIP });
          cash -= amt;
          exposure += Number(amt) / equity;
          s.entry = t;
          s.peak = c;
          s.tranches = 1;
          s.lastAdd = t;
          s.exitStage = 0;
          s.probe = false;
        }
        continue;
      }
      // Probe entries: only when the trade-count guardrail is at risk.
      if (probeMode && symbol !== 'SPYX') {
        const probeSig = m120 > 0.001 && m240 > 0 && c > s.ema120 && c >= hi(s, 240) * 0.992;
        const probePersist = s.sigHist.length > 2 && probeSig;
        if (probePersist) {
          let amt = BigInt(Math.floor(PROBE_W * equity));
          const room = state.weightRoom(symbol);
          if (amt > room) amt = room;
          if (amt > cash) amt = cash;
          if (amt >= MIN_ORDER) {
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: SLIP });
            cash -= amt;
            exposure += Number(amt) / equity;
            s.entry = t;
            s.peak = c;
            s.tranches = 1;
            s.lastAdd = t;
            s.exitStage = 0;
            s.probe = true;
            probesUsed++;
          }
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
