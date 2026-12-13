// Launch-sniper for the pump.fun paper sprint (agent-fun/replay/v2).
//
// Idea, from measuring the kit's dev window (24h, 1222 sampled mints):
//  - A coin's price jumps in its first few slots after creation (median +17% by
//    +3 slots) and then mean-reverts: buying at +10 slots and holding to +300
//    slots has a negative mean return in every early-signal bucket. Momentum
//    entries after a run-up lose badly (11-15% win rate); dip-buying loses too.
//    The only regime that is close to breakeven is: buy at launch, exit within
//    a few slots. Every round trip costs ~2.5% curve fees + 2 tx fees, so the
//    whole game is (a) pay as little fee per trade as possible, (b) skip the
//    coins that dump hardest, (c) get out before mean reversion.
//  - Fees dominate: never split an order (each piece pays its own tx fee),
//    never send a buy under 0.02 SOL (tx fee alone is >1% of it), keep the
//    buy slippage tight (300 bps) so a fill that jumped in the 2-slot latency
//    is refused instead of chasing the top of the spike.
//  - Filters that helped on dev (each checked in isolation and in combination):
//    creator bought something in the create slot (devBuy >= 0.02 SOL; a
//    creator with nothing in is a strong dump signal) but not a whale
//    (devBuy <= 2.5 SOL; big creator buys precede dumps), and at most 3
//    distinct non-creator buyers seen before entry (more = bundled launch).
//  - Exits are fast by design: take profit +15%, stop loss -12%, hard exit
//    after 5 slots, exit if the creator sells after we entered. Sells go out
//    with 500 bps slippage so a fill that gapped down in the 2-slot latency
//    is refused and retried instead of dumping into the crash. Letting a
//    winner ride (partial TP + trailing stop, holds of 300-1000 slots) tested
//    much worse (-0.52 vs -0.19 SOL): the tail does not pay for the bleed.
//  - Guardrail insurance: the final window is 6h, the guardrail needs >= 20
//    coins with a >= 0.01 SOL round trip. The quality sleeve trades ~22 coins
//    per 6h on dev pace, too close to 20. A filler sleeve watches the pace
//    (qualifying coins vs elapsed block time over a 6h horizon) and, only when
//    the projection falls short, buys unfiltered launches at 0.012 SOL
//    (a hair above the 0.01 SOL guardrail minimum, so rounding can never
//    push a filler round trip below it) with the same fast exits. It costs a little expected value and
//    buys a lot of guardrail safety.
//
// Deterministic: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest/oldest age (slots since create) at which a first buy may be decided. */
  minAge: number;
  maxAge: number;
  /** Total SOL to aim for per coin (one buy; the 1%-of-reserve cap usually binds first). */
  stakeSol: number;
  /** Smallest single buy worth paying the tx fee for (SOL). */
  minBuySol: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: lamports window. */
  minDevBuyLamports: number;
  maxDevBuyLamports: number;
  /** Distinct non-creator buyers seen before entry, at most. */
  maxBuyers: number;
  /** Trades seen before entry, at least (0 = off; hot-launch filter). */
  minTrades: number;
  /** Buys after the first one: off (adds tested worse). */
  maxAdds: number;
  /** Slippage allowed on buys (bps). */
  buySlippageBps: number;
  /** Slippage allowed on sells (bps): wide, exits must land. */
  sellSlippageBps: number;
  /** Take profit / stop loss vs cost incl. tx fees paid (bps). */
  tpBps: number;
  slBps: number;
  /** Hard exit this many slots after the buy filled. */
  maxHoldSlots: number;
  /** Exit if the creator sells after we entered. */
  exitOnDevSell: boolean;
  /** Filler sleeve: buy size (SOL), pace horizon (s), projection target, activation delay (s). */
  fillerBuySol: number;
  fillerHorizonSecs: number;
  fillerTargetCoins: number;
  fillerArmSecs: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 0,
  maxAge: 3,
  stakeSol: 0.1,
  minBuySol: 0.02,
  minRealSol: 0.3,
  maxRealSol: 30,
  minDevBuyLamports: 20_000_000,
  maxDevBuyLamports: 2_500_000_000,
  maxBuyers: 3,
  minTrades: 0,
  maxAdds: 0,
  buySlippageBps: 300,
  sellSlippageBps: 500,
  tpBps: 1500,
  slBps: 1200,
  maxHoldSlots: 5,
  exitOnDevSell: true,
  fillerBuySol: 0.012,
  fillerHorizonSecs: 21_600,
  fillerTargetCoins: 28,
  fillerArmSecs: 3600,
};

const LAMPORTS = 1e9;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps, charged on each side
const BPS = 10_000n;
const QUALIFY_LAMPORTS = 10_000_000n; // guardrail round-trip minimum: 0.01 SOL

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  trades: number;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  buysSent: number;
  spentSent: bigint;
  done: boolean;
  complete: boolean;
  /** Bought by the quality sleeve (counts toward the guardrail pace). */
  qualified: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay after curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const stake = BigInt(Math.round(p.stakeSol * LAMPORTS));
  const minBuy = BigInt(Math.round(p.minBuySol * LAMPORTS));
  const fillerBuy = BigInt(Math.round(p.fillerBuySol * LAMPORTS));
  let firstTime: number | null = null;
  let nowTime = 0;
  let qualCoins = 0;

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > nowTime) nowTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          mint: e.mint,
          createSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          buyers: new Set(),
          trades: 0,
          bought: 0n,
          soldByOthers: 0n,
          bigSellBps: 0n,
          lastTradeSlot: e.slot,
          buysSent: 0,
          spentSent: 0n,
          done: false,
          complete: false,
          qualified: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.trades += 1;
        c.lastTradeSlot = e.slot;
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n) {
            const bps = (sol * BPS) / rqBefore;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) {
          c.complete = true;
          c.done = true;
        }
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  }

  /** Quality-sleeve entry test (launch sniper filters). */
  function qualityOk(c: Coin, curve: { real_quote_reserves: bigint }): boolean {
    const rq = curve.real_quote_reserves;
    if (rq < BigInt(Math.round(p.minRealSol * LAMPORTS)) || rq > BigInt(Math.round(p.maxRealSol * LAMPORTS))) return false;
    if (c.devBuy < BigInt(p.minDevBuyLamports) || c.devBuy > BigInt(p.maxDevBuyLamports)) return false;
    if (c.buyers.size > p.maxBuyers) return false;
    if (c.trades < p.minTrades) return false;
    if (c.devSold) return false;
    return true;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });

      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
          const c = coins.get(f.mint);
          held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), devSoldAtOpen: c?.devSold ?? false });
          if (c !== undefined && !c.qualified && BigInt(f.quote_lamports) >= QUALIFY_LAMPORTS) {
            c.qualified = true;
            qualCoins += 1;
          }
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      // Exits first: fast by design (TP / SL / max-hold / creator sold).
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const c = coins.get(mint);
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, devSoldAtOpen: c?.devSold ?? false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * (BPS + BigInt(p.tpBps))) exit = true;
          if (value * BPS <= basis * (BPS - BigInt(p.slBps))) exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        if (c !== undefined && p.exitOnDevSell && c.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlippageBps });
        selling.add(mint);
        if (c !== undefined) c.done = true;
      }

      // Filler sleeve: only when the quality pace projects short of the guardrail.
      let fillerOn = false;
      if (firstTime !== null && nowTime - firstTime >= p.fillerArmSecs) {
        const elapsed = Math.max(1, nowTime - firstTime);
        const projected = (qualCoins * p.fillerHorizonSecs) / elapsed;
        fillerOn = projected < p.fillerTargetCoins;
      }

      // Entries.
      let free = state.freeCashLamports() - tx * BigInt(orders.length);
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (c.done || c.complete) continue;
        const age = state.slot - c.createSlot;
        if (age < p.minAge || age > p.maxAge) {
          if (age > p.maxAge) c.done = true;
          continue;
        }
        if (c.buysSent > p.maxAdds) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (hasPending(state, c.mint, 'buy') || selling.has(c.mint)) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const isQuality = qualityOk(c, curve);
        if (!isQuality && !fillerOn) continue;
        if (!isQuality && c.devSold) continue; // filler still skips creator dumps
        const want = isQuality ? stake : fillerBuy;
        const room = want - c.spentSent;
        if (room < minBuy && isQuality) continue;
        if (room < fillerBuy && !isQuality) continue;
        const maxBuy = state.maxBuyLamports(c.mint);
        const amount = room < maxBuy ? room : maxBuy;
        const floor = isQuality ? minBuy : fillerBuy;
        if (amount < floor) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
        free -= amount + tx;
        c.buysSent += 1;
        c.spentSent += amount;
        open += 1;
      }
      return orders;
    },
  };
}
