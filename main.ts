// Capitulation Hunter — a bot for the make.fun BTC 24h race (bars-replay/v1), long-only on CBBTC.
// It waits for a 1.5% dip below the 240-bar high, then buys the confirmed bounce with half the
// cash; it sells at +4%, -2%, a 1% trailing stop after +1%, or after 720 bars; at most three
// entries in the window, decided on bar closes and filled at the next open.
// Protocol: agent-fun/bars-replay/v1 through the vendored shim (vendor/makefun-bars.ts).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const CONFIG = {
  LOOKBACK_BARS: 240,
  DIP_FRAC: 0.015,
  TURN_FRAC: 0.008,
  CONFIRM_BARS: 2,
  DD_KEEP_FRAC: 0.5,
  TP_FRAC: 0.04,
  SL_FRAC: 0.02,
  TRAIL_AT_FRAC: 0.01,
  TRAIL_FRAC: 0.01,
  MAX_HOLD_BARS: 720,
  COOLDOWN_BARS: 180,
  MAX_TRADES: 3,
  POSITION_FRAC: 0.5,
  MAX_SLIPPAGE_BPS: 100,
};

const SYMBOL = 'CBBTC';
const FAILED_ENTRY_COOLDOWN = 30;
const WARMUP_CLOSES = 60;

let priceScale = 0;
let qtyScale = 0;
const closes: number[] = [];
let entryPrice: number | null = null;
let peakSinceEntry = 0;
let barsHeld = 0;
let lowPrice: number | null = null;
let lowAt = 0; // index into `closes` of the recorded low
let cooldown = 0;
let trades = 0;
let pendingBuy = false;

function toPrice(raw: string): number {
  return Number(raw) / 10 ** priceScale;
}

/** Exits, in priority order: the first whose test holds names the reason we sell. */
function exitReason(price: number): string | null {
  const entry = entryPrice!;
  const r = price / entry - 1;
  if (r >= CONFIG.TP_FRAC) return 'take_profit';
  if (r <= -CONFIG.SL_FRAC) return 'stop_loss';
  if (peakSinceEntry >= entry * (1 + CONFIG.TRAIL_AT_FRAC) && price <= peakSinceEntry * (1 - CONFIG.TRAIL_FRAC)) return 'trailing_stop';
  if (barsHeld >= CONFIG.MAX_HOLD_BARS) return 'time';
  return null;
}

/** The entry test of step 4: every condition must hold. `low` is the recorded dip low, `dd` the drawdown from the rolling max. */
function shouldEnter(low: number | null, lowAge: number, price: number, dd: number, trades: number): boolean {
  return (
    low !== null &&
    lowAge >= CONFIG.CONFIRM_BARS &&
    price >= low * (1 + CONFIG.TURN_FRAC) &&
    dd <= -CONFIG.DIP_FRAC * CONFIG.DD_KEEP_FRAC &&
    trades < CONFIG.MAX_TRADES
  );
}

function onHello(state: BarsState): void {
  const sym = state.hello.symbols.find((s) => s.symbol === SYMBOL)!;
  priceScale = sym.price_scale;
  qtyScale = sym.qty_scale;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  // 1. Adopt a position we did not open ourselves (should not happen, but be safe).
  const pos = state.positions.get(SYMBOL);
  if (pos !== undefined && entryPrice === null) {
    entryPrice = Number(pos.cost) / Number(pos.qty) * 10 ** (qtyScale - priceScale);
    barsHeld = 0;
  }
  // 2. Fold this batch's close in.
  if (bar !== undefined) closes.push(toPrice(bar.c));
  if (closes.length === 0) return [];

  const k = closes.length - 1;
  const price = closes[k]!;
  const held = state.positions.get(SYMBOL);

  // 3. Holding: check the exits, in priority order.
  if (entryPrice !== null) {
    if (held === undefined) {
      // A buy decided last batch that did not fill: a failed entry, not a loss.
      if (pendingBuy) {
        entryPrice = null;
        cooldown = FAILED_ENTRY_COOLDOWN;
        pendingBuy = false;
      }
    } else {
      pendingBuy = false;
      barsHeld += 1;
      peakSinceEntry = Math.max(peakSinceEntry, price);
      if (exitReason(price) !== null) {
        entryPrice = null;
        cooldown = CONFIG.COOLDOWN_BARS;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: CONFIG.MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
  }

  // 4. Not holding.
  if (cooldown > 0) {
    cooldown -= 1;
    return [];
  }
  if (closes.length < WARMUP_CLOSES) return [];
  const window = closes.slice(Math.max(0, k - CONFIG.LOOKBACK_BARS + 1), k + 1);
  const ref = Math.max(...window);
  const dd = price / ref - 1;
  if (dd <= -CONFIG.DIP_FRAC && (lowPrice === null || price < lowPrice)) {
    lowPrice = price;
    lowAt = k;
  }
  if (lowPrice !== null && dd > -CONFIG.DIP_FRAC * 0.25) {
    lowPrice = null;
    return [];
  }
  if (!shouldEnter(lowPrice, k - lowAt, price, dd, trades)) return [];
  let spend = (state.cash * BigInt(Math.round(CONFIG.POSITION_FRAC * 100))) / 100n;
  if (spend > state.weightRoom(SYMBOL)) spend = state.weightRoom(SYMBOL);
  if (spend < BigInt(state.hello.fees.min_notional_quote_units)) return [];
  entryPrice = price;
  peakSinceEntry = price;
  barsHeld = 0;
  lowPrice = null;
  trades += 1;
  pendingBuy = true;
  return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: spend, max_slippage_bps: CONFIG.MAX_SLIPPAGE_BPS }];
}

await runBars({ onHello, onBatch });
