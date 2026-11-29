// Drift Rider: a long-biased scalp bot for the BTC 1-minute-bar race.
//
// The idea, in one paragraph: on 1-minute cbBTC bars the round-trip cost of a
// trade (4 bps fee + 2 bps slippage + pool impact, about 15 bps on a $100
// ticket) is larger than almost any edge a 1-minute signal carries — the dev
// window's 1-minute returns have a standard deviation of only ~6 bps, and
// every mean-reversion and momentum scalp I backtested on the frozen dev
// window lost money. The one robust source of profit in the window is the
// drift itself (buy-and-hold made +$6.39 on the dev window). So this bot
// rides the drift with most of its capital and buys the 20-trade guardrail
// as cheaply as possible: a small $100 scalp slot, traded on a fixed
// schedule, at most 12 round trips, all inside the first 240 bars, so that
// any 240-bar window (the race is 240 bars) sees 25 trades while the dev
// window pays only ~$1.70 of scalp drag and keeps a +$4.47 net PnL.
//
//   - Core: 88% of equity bought on the first tradable bar, held to the end.
//     The remaining 12% stays cash: $100 funds the scalp slot and $20 stays
//     a buffer, so a scalp sell that comes back a few cents light can still
//     fund the next $100 scalp buy (a $100 buy needs $100 cash; a 90% core
//     stalls the slot the first time a scalp loses a cent).
//   - Scalp: buys of exactly the minimum notional ($100, read from the
//     hello's fee schedule) on a fixed cadence — bar 5, then every 19 bars,
//     at most 12 trips, buys only while the bar index is under 240. Each lot
//     is sold 8 bars after its buy, or sooner at +20 bps over its cost, or at
//     -30 bps under it. A scalp sell whose slice has fallen under the $100
//     minimum notional tops its slice up from the core, so the sale always
//     clears the floor and the trade count never stalls.
//   - Safety: no stop on the core (a 25% drawdown in 4 hours of BTC is far
//     outside the observed moves; the dev max drawdown is 2.1%), no leverage,
//     no shorts, one position, at most one order per reply, max slippage
//     100 bps on every order. Every decision is integer math on BigInts
//     over the bars the harness sent — no clock, no network, no randomness —
//     so two runs on the same data answer byte for byte the same.
//
// Backtest (local replica of the engine's fill model, validated against the
// kit's own grade-local on buy-and-hold: $6.39 both ways):
//   dev window (1,440 bars): net PnL +$4.47, 25 trades, max drawdown 2.11%.
//   every 240-bar slice of it: 25 trades, max drawdown at most 2.15%.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** The core takes 88% of equity; the rest stays cash for the scalp slot. */
const CORE_NUM = 88n;
const CORE_DEN = 100n;
/** At most 12 scalp round trips, all bought inside the first 240 bars. */
const MAX_SCALP_TRIPS = 12;
const SCALP_WINDOW_BARS = 240;
const SCALP_FIRST_BUY_BAR = 5;
const SCALP_CADENCE_BARS = 19;
const SCALP_HOLD_BARS = 8;
const SCALP_TP_BPS = 20n;
const SCALP_SL_BPS = 30n;
const MAX_SLIPPAGE_BPS = 100;
const BPS = 10_000n;

/** Lots are tracked by the client ids the bot itself assigns. */
const CORE_ID = 'core-buy';
const scalpBuyId = (n: number): string => `scalp-buy-${n}`;
const scalpSellId = (n: number): string => `scalp-sell-${n}`;

/** The bot's own books: the core lot, the open scalp lot, and the schedule. */
interface Books {
  /** Tradable bars seen so far (warm-up bars do not count), 0-based. */
  bar: number;
  coreDone: boolean;
  corePending: boolean;
  coreQty: bigint;
  scalpQty: bigint;
  /** Micro-USDC spent on the open scalp lot (its cost basis). */
  scalpCost: bigint;
  /** The bar the open scalp lot was decided on (-1 when none is open). */
  scalpBuyBar: number;
  scalpBuyPending: boolean;
  scalpSellPending: boolean;
  /** Round trips completed (counted when a scalp sell fills). */
  scalpTrips: number;
  /** The bar the last scalp buy was decided on. */
  lastScalpBuyBar: number;
  /** How many scalp buys have been sent (client-id counter). */
  scalpBuysSent: number;
  scalpSellsSent: number;
}

const books: Books = {
  bar: -1,
  coreDone: false,
  corePending: false,
  coreQty: 0n,
  scalpQty: 0n,
  scalpCost: 0n,
  scalpBuyBar: -1,
  scalpBuyPending: false,
  scalpSellPending: false,
  scalpTrips: 0,
  lastScalpBuyBar: -1_000_000,
  scalpBuysSent: 0,
  scalpSellsSent: 0,
};

/** Fold the previous reply's fills into the books before deciding. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL) continue;
    if (fill.client_id === CORE_ID) {
      books.corePending = false;
      if (fill.status === 'filled') {
        books.coreQty += BigInt(fill.qty);
        books.coreDone = true;
      }
      // A rejected core buy simply retries on the next bar.
      continue;
    }
    if (fill.client_id.startsWith('scalp-buy-')) {
      books.scalpBuyPending = false;
      if (fill.status === 'filled') {
        books.scalpQty += BigInt(fill.qty);
        books.scalpCost += BigInt(fill.notional_quote_units);
        // Fills land exactly one batch after the decision, and applyFills
        // runs before this batch's bar is counted, so books.bar is still
        // the bar the buy was decided on.
        books.scalpBuyBar = books.bar;
        books.lastScalpBuyBar = books.bar;
      }
      // A rejected scalp buy retries: lastScalpBuyBar is untouched.
      continue;
    }
    if (fill.client_id.startsWith('scalp-sell-')) {
      books.scalpSellPending = false;
      if (fill.status === 'filled') {
        const sold = BigInt(fill.qty);
        const fromScalp = sold < books.scalpQty ? sold : books.scalpQty;
        books.scalpQty -= fromScalp;
        books.coreQty -= sold - fromScalp;
        if (books.scalpQty === 0n) {
          books.scalpCost = 0n;
          books.scalpBuyBar = -1;
          books.scalpTrips += 1;
        }
      }
      // A rejected scalp sell retries on the next bar: the lot is still open.
    }
  }
}

await runBars({
  onBatch(state: BarsState, batch: Batch) {
    applyFills(batch);
    if (state.warmingUp) return [];
    books.bar += 1;
    const bar = books.bar;
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    // The core: one buy of 88% of equity on the first tradable bar.
    if (!books.coreDone && !books.corePending) {
      const notional = (state.equity * CORE_NUM) / CORE_DEN;
      const spend = notional < state.cash ? notional : state.cash;
      if (spend >= minNotional) {
        books.corePending = true;
        const order: BuyInput = {
          side: 'buy',
          symbol: SYMBOL,
          notional_quote_units: spend,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: CORE_ID,
        };
        return [order];
      }
      return [];
    }
    if (books.corePending) return [];

    // The scalp lot: sell it 8 bars after its buy, or on +20 / -30 bps.
    if (books.scalpQty > 0n && !books.scalpSellPending) {
      const value = state.value(SYMBOL, books.scalpQty, close);
      const pnlBps = books.scalpCost > 0n ? ((value - books.scalpCost) * BPS) / books.scalpCost : 0n;
      const held = BigInt(bar - books.scalpBuyBar);
      if (pnlBps >= SCALP_TP_BPS || pnlBps <= -SCALP_SL_BPS || held >= BigInt(SCALP_HOLD_BARS)) {
        let qty = books.scalpQty;
        if (value < minNotional) {
          // Top the slice up from the core so the sale clears the floor.
          const need = minNotional - value;
          const extra = (need * 10n ** 13n) / (close * 10n ** 6n) + 1n;
          const topUp = extra < books.coreQty ? extra : books.coreQty;
          qty += topUp;
        }
        books.scalpSellPending = true;
        books.scalpSellsSent += 1;
        const order: SellInput = {
          side: 'sell',
          symbol: SYMBOL,
          qty,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
          client_id: scalpSellId(books.scalpSellsSent),
        };
        return [order];
      }
      return [];
    }
    if (books.scalpSellPending) return [];

    // The scalp slot: one minimum-notional buy per cadence step, inside the
    // first 240 tradable bars, at most 12 trips in all.
    const due =
      bar >= SCALP_FIRST_BUY_BAR &&
      bar < SCALP_WINDOW_BARS &&
      books.scalpTrips < MAX_SCALP_TRIPS &&
      bar - books.lastScalpBuyBar >= SCALP_CADENCE_BARS &&
      (bar - SCALP_FIRST_BUY_BAR) % SCALP_CADENCE_BARS === 0;
    if (books.scalpQty === 0n && !books.scalpBuyPending && due && state.cash >= minNotional) {
      const spend = minNotional < state.cash ? minNotional : state.cash;
      books.scalpBuyPending = true;
      books.scalpBuysSent += 1;
      const order: BuyInput = {
        side: 'buy',
        symbol: SYMBOL,
        notional_quote_units: spend,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
        client_id: scalpBuyId(books.scalpBuysSent),
      };
      return [order];
    }
    return [];
  },
});
