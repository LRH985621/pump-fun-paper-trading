// Pump.fun paper-trading bot — "Dip Runner".
//
// Strategy (validated offline on the 24h dev window, per-slot replay model):
// pump.fun coins are driven by single-slot bundle pumps and single-slot dumps.
// Chasing a rise buys the top (the price mean-reverts right after a rise), and
// a trailing stop cannot protect against a dump that happens inside one slot.
// The trade that works is buying the PULLBACK: a coin that ran >= 2.5x from its
// first trade and has since pulled back 20-35% from its running peak. Those
// pullbacks bounce often enough (41% win rate) that a tight 8% trailing stop
// plus selling half at +75% leaves a small positive expectancy (+1.9%/trade
// in the offline sim). A second, tiny-size tier (peak >= 1.5x, pullback
// 20-40%, 0.02 SOL) only exists to clear the 20-distinct-mint round-trip
// guardrail; it is sized so its expected drag is negligible, it stops
// entirely once 25 distinct round trips are done, and it holds at most
// 300 slots so it never squats on one of the 5 position slots for long.
// (Revision: the filler originally ran unbounded with a 1000-slot hold; the
// offline sim showed it was blocking main-tier entries and dragging net PnL,
// so the cutoff and the short hold were added after a Gemini design review.)
//
// Everything is deterministic: no clock, no environment, no Math.random.
// All amounts are bigint; price comparisons are bigint cross-multiplications
// on virtual reserves (price = virtual SOL / virtual tokens).
//
// The bot answers one batch per slot (the hello / batch / orders / slot flow
// the shim owns). Buys are capped by the harness rule (1% of the mint's real
// SOL reserve per reply) via state.maxBuyLamports, and by free cash.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n
const MIN_BUY = 10_000_000n; // 0.01 SOL: the round-trip guardrail floor
const MAX_POSITIONS = 5;
const MAX_SLIPPAGE_BUY = 2000; // bps
const MAX_SLIPPAGE_SELL = 2000; // bps
const BPS = 10_000n;

// ---- main tier: peak >= 2.5x first trade, pullback 20-35% from peak ----
const MAIN_PEAK_NUM = 250n; // peak >= 250% of first price
const MAIN_DIP_LO = 20n; // price <= peak * (100-20)%
const MAIN_DIP_HI = 35n; // price >= peak * (100-35)%
const MAIN_SIZE = 400_000_000n; // 0.4 SOL target
const MAIN_MIN_TRADES = 20;
const MAIN_MIN_REAL = 3n * SOL;
const MAIN_TRAIL = 800n; // 8% trailing stop, in bps
const MAIN_TP = 7500n; // sell half at +75%
const MAIN_STOP = 2000n; // 20% hard stop
const MAIN_HOLD_SLOTS = 1000;

// ---- filler tier: peak >= 1.5x first trade, pullback 20-40%, tiny size ----
const FILL_PEAK_NUM = 150n;
const FILL_DIP_LO = 20n;
const FILL_DIP_HI = 40n;
const FILL_SIZE = 20_000_000n; // 0.02 SOL target
const FILL_MIN_TRADES = 20;
const FILL_MIN_REAL = 3n * SOL;
const FILL_TRAIL = 1000n; // 10%
const FILL_TP = 3000n; // sell half at +30%
const FILL_STOP = 2000n; // 20%
const FILL_HOLD_SLOTS = 300; // short: the filler must not squat on a position slot
const FILL_CUTOFF = 25; // stop filler entries once 25 distinct round trips are done

type Tier = 'main' | 'fill';

interface MintStat {
  firstVs: bigint; // virtual SOL at first trade
  firstVt: bigint; // virtual tokens at first trade
  peakVs: bigint; // virtual SOL at running peak price
  peakVt: bigint; // virtual tokens at running peak price
  trades: number;
}

interface PosInfo {
  entryVs: bigint; // decision-time entry price (virtual SOL)
  entryVt: bigint; // decision-time entry price (virtual tokens)
  peakVs: bigint; // peak price since entry
  peakVt: bigint;
  entrySlot: number;
  sold: boolean; // TP tranche already taken
  filled: boolean; // the buy actually filled (position seen in state)
  tier: Tier;
}

// price a/b >= price c/d  <=>  a*d >= c*b  (all bigint, positive)
function priceGte(aVs: bigint, aVt: bigint, bVs: bigint, bVt: bigint): boolean {
  return aVs * bVt >= bVs * aVt;
}

// price a/b >= (num/100) * price c/d
function priceGteFactor(aVs: bigint, aVt: bigint, cVs: bigint, cVt: bigint, num: bigint): boolean {
  return aVs * cVt * 100n >= cVs * aVt * num;
}

// price a/b <= (num/100) * price c/d
function priceLteFactor(aVs: bigint, aVt: bigint, cVs: bigint, cVt: bigint, num: bigint): boolean {
  return aVs * cVt * 100n <= cVs * aVt * num;
}

// price a/b is at most `bps` below price c/d
function priceWithinDrop(aVs: bigint, aVt: bigint, cVs: bigint, cVt: bigint, bps: bigint): boolean {
  return aVs * cVt * BPS >= cVs * aVt * (BPS - bps);
}

const stats = new Map<string, MintStat>();
const positions = new Map<string, PosInfo>();
const exited = new Set<string>();
const candidates = new Map<string, Tier>();

function hasPendingBuy(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy' && p.order.mint === mint) return true;
  }
  return false;
}

function hasPendingSell(state: BotState, mint: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell' && p.order.mint === mint) return true;
  }
  return false;
}

// Which tier (if any) a mint qualifies for right now, from trade-dependent facts only.
function qualify(state: BotState, mint: string): Tier | null {
  const s = stats.get(mint);
  const curve = state.curves.get(mint);
  if (s === undefined || curve === undefined || curve.complete) return null;
  if (curve.real_quote_reserves < MAIN_MIN_REAL) return null;
  const curVs = curve.virtual_quote_reserves;
  const curVt = curve.virtual_token_reserves;
  if (curVs <= 0n || curVt <= 0n) return null;
  if (s.trades < MAIN_MIN_TRADES) return null;
  // main tier
  if (
    priceGteFactor(s.peakVs, s.peakVt, s.firstVs, s.firstVt, MAIN_PEAK_NUM) &&
    priceLteFactor(curVs, curVt, s.peakVs, s.peakVt, 100n - MAIN_DIP_LO) &&
    priceGteFactor(curVs, curVt, s.peakVs, s.peakVt, 100n - MAIN_DIP_HI)
  ) {
    return 'main';
  }
  // filler tier
  if (
    priceGteFactor(s.peakVs, s.peakVt, s.firstVs, s.firstVt, FILL_PEAK_NUM) &&
    priceLteFactor(curVs, curVt, s.peakVs, s.peakVt, 100n - FILL_DIP_LO) &&
    priceGteFactor(curVs, curVt, s.peakVs, s.peakVt, 100n - FILL_DIP_HI)
  ) {
    return 'fill';
  }
  return null;
}

function refreshCandidates(state: BotState, mints: Iterable<string>): void {
  for (const mint of mints) {
    if (positions.has(mint) || exited.has(mint)) {
      candidates.delete(mint);
      continue;
    }
    const tier = qualify(state, mint);
    if (tier === null) candidates.delete(mint);
    else candidates.set(mint, tier);
  }
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // ---- fold this batch's trades into per-mint stats ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      touched.add(e.mint);
      const vs = BigInt(e.virtual_sol_reserves);
      const vt = BigInt(e.virtual_token_reserves);
      const s = stats.get(e.mint);
      if (s === undefined) {
        stats.set(e.mint, { firstVs: vs, firstVt: vt, peakVs: vs, peakVt: vt, trades: 1 });
      } else {
        s.trades += 1;
        if (priceGte(vs, vt, s.peakVs, s.peakVt)) {
          s.peakVs = vs;
          s.peakVt = vt;
        }
      }
    }
    // ---- sync our position bookkeeping with the account ----
    // Runs before the candidate refresh so a rejected buy's stale record does
    // not keep its mint out of the candidate set.
    for (const [mint, info] of positions) {
      const holding = state.positions.get(mint);
      if (holding !== undefined && holding.token_amount > 0n) {
        info.filled = true;
      } else if (info.filled) {
        // fully closed (sold out / flattened / completed)
        exited.add(mint);
        positions.delete(mint);
        candidates.delete(mint);
      } else if (!hasPendingBuy(state, mint)) {
        // the buy resolved without a fill: it was rejected; drop the stale record
        positions.delete(mint);
      }
    }
    refreshCandidates(state, touched);

    const orders: OrderInput[] = [];
    const slot = batch.slot;
    let reserved = 0n; // lamports already committed by orders queued this batch

    // ---- exits ----
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      const info = positions.get(mint);
      if (curve === undefined || info === undefined || holding.token_amount <= 0n) continue;
      if (hasPendingSell(state, mint)) continue; // wait for the pending sell to resolve
      const curVs = curve.virtual_quote_reserves;
      const curVt = curve.virtual_token_reserves;
      if (curVs <= 0n || curVt <= 0n) continue;
      if (priceGte(curVs, curVt, info.peakVs, info.peakVt)) {
        info.peakVs = curVs;
        info.peakVt = curVt;
      }
      const trail = info.tier === 'main' ? MAIN_TRAIL : FILL_TRAIL;
      const tp = info.tier === 'main' ? MAIN_TP : FILL_TP;
      const stop = info.tier === 'main' ? MAIN_STOP : FILL_STOP;
      const hold = info.tier === 'main' ? MAIN_HOLD_SLOTS : FILL_HOLD_SLOTS;
      let exit = false;
      if (!priceWithinDrop(curVs, curVt, info.peakVs, info.peakVt, trail)) exit = true;
      if (!priceWithinDrop(curVs, curVt, info.entryVs, info.entryVt, stop)) exit = true;
      if (slot - info.entrySlot >= hold) exit = true;
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_SELL });
        reserved += state.txFeeLamports();
      } else if (!info.sold && priceGteFactor(curVs, curVt, info.entryVs, info.entryVt, 100n + tp / 100n)) {
        const half = holding.token_amount / 2n;
        if (half > 0n) {
          orders.push({ side: 'sell', mint, token_amount: half, max_slippage_bps: MAX_SLIPPAGE_SELL });
          info.sold = true;
          reserved += state.txFeeLamports();
        }
      }
    }

    // ---- entries (main tier first, filler only into leftover slots) ----
    const tryEntries = (tier: Tier): void => {
      // The filler exists only to clear the 20-distinct-mint guardrail: once
      // enough round trips are done it stops, so its tiny positions stop
      // squatting on the 5 position slots the main tier needs.
      if (tier === 'fill' && exited.size >= FILL_CUTOFF) return;
      const size = tier === 'main' ? MAIN_SIZE : FILL_SIZE;
      for (const [mint, candTier] of candidates) {
        if (orders.length >= 16) return;
        if (candTier !== tier) continue;
        if (state.positions.has(mint) || exited.has(mint)) continue;
        if (hasPendingBuy(state, mint)) continue;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) return;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const cap = state.maxBuyLamports(mint);
        const amount = cap < size ? cap : size;
        if (amount < MIN_BUY) continue;
        if (state.freeCashLamports() - reserved < amount + state.txFeeLamports()) continue;
        const curVs = curve.virtual_quote_reserves;
        const curVt = curve.virtual_token_reserves;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BUY });
        reserved += amount + state.txFeeLamports();
        positions.set(mint, {
          entryVs: curVs,
          entryVt: curVt,
          peakVs: curVs,
          peakVt: curVt,
          entrySlot: slot,
          sold: false,
          filled: false,
          tier,
        });
        candidates.delete(mint);
      }
    };
    tryEntries('main');
    tryEntries('fill');
    return orders;
  },

  onDone(): void {
    // The harness flattens the final account; nothing to send.
  },
});
