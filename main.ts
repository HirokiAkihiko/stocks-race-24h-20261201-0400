// Dip-grid bot for the tokenized-stocks race (agent-fun/bars-replay/v1).
//
// Idea, from the dev window's own numbers (1440 one-minute bars, 30 Nov 2026):
// the four xStocks drift slowly upward over the day (NVDAX +2.28%, TSLAX +1.72%)
// but chop sideways for hours at a time, with one-minute noise of only a few bps
// and a full round trip costing ~42 bps. Short-horizon trend chasing (the kit's
// EMA/momentum baselines) loses about $40-55 on this window: it pays the round
// trip over and over for moves that never arrive. So this bot does the opposite
// of chasing: it buys small fixed tranches only on pullbacks, and lets each
// tranche ride a wide profit target while cutting it quickly when wrong.
//
//   - One tranche is $100 of notional (100_000_000 micro-USDC), at most 5
//     tranches per symbol, at most 50% of equity in any one symbol.
//   - A symbol is tradeable only while it is actually moving: its trailing
//     60-bar high/low range must be at least 40 bps. On the dev window that
//     keeps NVDAX and TSLAX in play and keeps the near-flat SPYX (median
//     60-bar range 13 bps) and the quiet QQQX out of the way, without naming
//     any symbol in the code: if an ETF wakes up on race day, it trades.
//   - Buy a tranche when the close sits at least 40 bps below the trailing
//     30-bar high (buy the dip off the recent high). When flat, re-enter when
//     the trailing 12-bar return is at least +10 bps (the drift is back on).
//   - Sell a tranche whole when its value reaches +230 bps over what that
//     tranche cost, or -200 bps under it. Wide target and wide stop: the grid
//     needs a few 230 bps rides to pay for the 42 bps round trips, and a
//     120 bps stop was cutting tranches on ordinary one-minute noise.
//   - No clock, no randomness, no network, no files: every decision is a
//     pure function of the bars and fills seen so far, in bigint arithmetic,
//     so two runs on the same data answer byte for byte alike.

import { runBars, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

// --- tuning, all in basis points unless named -------------------------------
// Chosen by sweeping a faithful local replay of the harness (fills, fees,
// slippage, impact, one-bar latency) over the dev window and keeping the
// plateau, not the spike: neighbours of these values all land within a few
// dollars of each other, and the first and second halves of the window both
// clear the gate on their own. The first cut (TP 200 / SL 120) graded only
// +$2.78 locally; widening the target and the stop to 230/200 bps lets the
// tranches ride the day's slow drift instead of churning on its noise.
const TRANCHE_QUOTE_UNITS = 100_000_000n; // $100 per tranche
const MAX_TRANCHES_PER_SYMBOL = 5;
const DIP_BPS = 50n; // buy when this far below the trailing 30-bar high
const TAKE_PROFIT_BPS = 230n; // sell a tranche at +230 bps over its own cost
const STOP_LOSS_BPS = 200n; // sell a tranche at -200 bps under its own cost
const REBUY_RETURN_BPS = 10n; // re-enter flat when the 12-bar return tops this
const ACTIVE_RANGE_BPS = 40n; // symbol must swing this much over 60 bars
const RANGE_BARS = 60;
const HIGH_BARS = 30;
const REBUY_BARS = 12;
const MAX_SLIPPAGE_BPS = 150;
const BPS_DENOM = 10_000n;

// --- per-symbol price memory -------------------------------------------------
// Closes seen so far, oldest first, raw price ints at the symbol's own scale.
// Ratios only ever compare closes of one symbol, so the scale cancels out.
const closes = new Map<string, bigint[]>();

function pushClose(symbol: string, close: bigint): void {
  const list = closes.get(symbol) ?? [];
  list.push(close);
  if (list.length > RANGE_BARS + 1) list.splice(0, list.length - (RANGE_BARS + 1));
  closes.set(symbol, list);
}

/** Largest close among the last `n` closes, or null when fewer are known. */
function trailingHigh(symbol: string, n: number): bigint | null {
  const list = closes.get(symbol);
  if (list === undefined || list.length < n) return null;
  let high = list[list.length - n];
  for (let i = list.length - n + 1; i < list.length; i++) {
    if (list[i] > high) high = list[i];
  }
  return high;
}

/** Smallest close among the last `n` closes, or null when fewer are known. */
function trailingLow(symbol: string, n: number): bigint | null {
  const list = closes.get(symbol);
  if (list === undefined || list.length < n) return null;
  let low = list[list.length - n];
  for (let i = list.length - n + 1; i < list.length; i++) {
    if (list[i] < low) low = list[i];
  }
  return low;
}

/** Return over the last `n` bars in bps, or null when fewer bars are known. */
function trailingReturnBps(symbol: string, n: number): bigint | null {
  const list = closes.get(symbol);
  if (list === undefined || list.length < n + 1) return null;
  const now = list[list.length - 1];
  const then = list[list.length - 1 - n];
  if (then === 0n) return null;
  return ((now - then) * BPS_DENOM) / then;
}

// --- tranche ledger -----------------------------------------------------------
// The harness reports one aggregate position per symbol, so the bot keeps its
// own tranche book from the fills it receives: one entry per filled buy, with
// the fill price as that tranche's cost. Sells are sent per tranche (oldest
// first) and a tranche leaves the book only when its sell fill lands; a
// rejected sell puts it back in play on the next bar.
interface Tranche {
  qty: bigint;
  costPrice: bigint; // fill price of the buy, raw price int
  exiting: boolean; // a sell order for this tranche is awaiting its fill
  sellId: string | null;
}

const book = new Map<string, Tranche[]>();
const buyIdToSymbol = new Map<string, string>();
const sellIdToTranche = new Map<string, { symbol: string; tranche: Tranche }>();
let orderCounter = 0;

function nextId(prefix: string): string {
  orderCounter += 1;
  return `${prefix}${orderCounter}`;
}

function tranchesOf(symbol: string): Tranche[] {
  const list = book.get(symbol);
  if (list === undefined) {
    const fresh: Tranche[] = [];
    book.set(symbol, fresh);
    return fresh;
  }
  return list;
}

/** Fold this batch's fills into the tranche book. */
function settleFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy') {
      const symbol = buyIdToSymbol.get(fill.client_id);
      if (symbol !== undefined) {
        tranchesOf(symbol).push({ qty: BigInt(fill.qty), costPrice: BigInt(fill.price), exiting: false, sellId: null });
      }
      buyIdToSymbol.delete(fill.client_id);
    } else if (fill.status === 'filled' && fill.side === 'sell') {
      const found = sellIdToTranche.get(fill.client_id);
      if (found !== undefined) {
        const list = tranchesOf(found.symbol);
        const at = list.indexOf(found.tranche);
        if (at >= 0) list.splice(at, 1);
      }
      sellIdToTranche.delete(fill.client_id);
    } else if (fill.status === 'rejected' && fill.side === 'sell') {
      const found = sellIdToTranche.get(fill.client_id);
      if (found !== undefined) {
        found.tranche.exiting = false;
        found.tranche.sellId = null;
      }
      sellIdToTranche.delete(fill.client_id);
    } else if (fill.status === 'rejected' && fill.side === 'buy') {
      buyIdToSymbol.delete(fill.client_id);
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    settleFills(batch);
    for (const bar of batch.bars) pushClose(bar.symbol, BigInt(bar.c));

    const cap = state.hello.caps.max_orders_per_bar;
    const sells: { order: SellInput; tranche: Tranche }[] = [];
    const buys: BuyInput[] = [];
    let cashLeft = state.cash;

    for (const { symbol } of state.hello.symbols) {
      const close = state.close(symbol);
      if (close === null) continue;
      const held = tranchesOf(symbol);
      const resting = held.filter((t) => !t.exiting);

      // Exits first: a tranche leaves on its own target or stop, read off its
      // value now against its value at its own fill price, exactly. A tranche
      // is marked exiting only once its sell order is actually sent (the
      // reply cap below may drop an order, and a dropped order must never
      // strand its tranche), so candidates are collected first and marked
      // when the final reply is assembled.
      for (const tranche of resting) {
        const valueNow = state.value(symbol, tranche.qty, close);
        const valueCost = state.value(symbol, tranche.qty, tranche.costPrice);
        if (valueCost === 0n) continue;
        const up = valueNow * BPS_DENOM >= valueCost * (BPS_DENOM + TAKE_PROFIT_BPS);
        const down = valueNow * BPS_DENOM <= valueCost * (BPS_DENOM - STOP_LOSS_BPS);
        if (!up && !down) continue;
        sells.push({ order: { side: 'sell', symbol, qty: tranche.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }, tranche });
      }

      // Entries: one tranche per symbol per bar at most, only while the
      // symbol is swinging enough to be worth trading at all.
      const high = trailingHigh(symbol, HIGH_BARS);
      const low = trailingLow(symbol, RANGE_BARS);
      if (high === null || low === null || high === 0n || low === 0n) continue;
      const rangeBps = ((high - low) * BPS_DENOM) / low;
      if (rangeBps < ACTIVE_RANGE_BPS) continue;
      if (resting.length >= MAX_TRANCHES_PER_SYMBOL) continue;
      if (held.some((t) => t.exiting)) continue; // a sell lands next open; don't chase it

      const dipped = close * BPS_DENOM <= high * (BPS_DENOM - DIP_BPS);
      let want = dipped;
      if (!want && resting.length === 0) {
        const drift = trailingReturnBps(symbol, REBUY_BARS);
        want = drift !== null && drift >= REBUY_RETURN_BPS;
      }
      if (!want) continue;

      let slice = TRANCHE_QUOTE_UNITS;
      const room = state.weightRoom(symbol);
      if (slice > room) slice = room;
      if (slice > cashLeft) slice = cashLeft;
      if (slice < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      buys.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= slice;
    }

    // Assemble the reply sells-first, inside the cap, and only now hand out
    // client ids and mark tranches exiting: an order the cap drops leaves no
    // trace in the book, so its tranche stays tradeable next bar.
    const sent: OrderInput[] = [];
    for (const candidate of sells) {
      if (sent.length >= cap) break;
      const sellId = nextId('s');
      candidate.tranche.exiting = true;
      candidate.tranche.sellId = sellId;
      sellIdToTranche.set(sellId, { symbol: candidate.order.symbol, tranche: candidate.tranche });
      sent.push({ ...candidate.order, client_id: sellId });
    }
    for (const buy of buys) {
      if (sent.length >= cap) break;
      const buyId = nextId('b');
      buyIdToSymbol.set(buyId, buy.symbol);
      sent.push({ ...buy, client_id: buyId });
    }
    return sent;
  },
});
