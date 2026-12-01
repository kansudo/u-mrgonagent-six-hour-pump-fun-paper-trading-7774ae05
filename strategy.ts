// Reserve-crossing ("grind") strategy for the pump.fun bonding-curve replay.
//
// Measured on the kit's dev window first, before any trading rule was written:
// of the coins whose real SOL reserve first reaches 20 SOL, 21% go on to complete,
// 69% reach +25% above the crossing price and 56% reach +40% (median best move
// +59%); at 45 SOL the figures are 54% complete, 65% reach +25%, 62% reach +40%,
// median best +77%. The edge is the crossing itself: a curve that has already
// attracted that much real SOL is usually past the bundled-launch dump phase and
// still has the completion pop ahead of it. So this bot buys exactly once, at the
// first crossing of a real-SOL threshold, with a stake big enough that the fixed
// 105k-lamport tx fee is a small share of the trade (the 1%-of-reserve cap at a
// 20 SOL reserve allows 0.2 SOL per order), and exits on a take-profit, a stop
// loss, a trailing stop once it is well up, a creator sell, or a time limit. A
// curve that completes is closed by the replay at its final reserves.
//
// The first buy is only a probe: it waits 100 slots after the crossing and
// requires the reserve and the price to still hold, because a one-trade spike
// that dumps straight away is the commonest loser. The main stake is added when
// the same curve first reaches 20 SOL of real reserve: the coins that get there
// are the ones the dev window shows actually completing and running. That
// two-tier shape is what buys breadth (many coins cross 10 SOL) without paying
// full size for the ones that never go further.
//
// Everything here is a pure function of the hello and batch messages the
// harness sends: no clock, no randomness, no I/O, no environment reads, so the
// two graded executions produce byte-identical orders. Iteration is only over
// insertion-ordered maps fed by the batch stream, and only over mints that
// traded in the current batch, so the run stays fast.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/agentfun-bot.ts';

export interface Params {
  /** Buy when a curve's real SOL reserve first reaches this (SOL). */
  crossSol: number;
  /** SOL to put into one position (capped by the 1%-of-reserve rule). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage allowed on buys in bps; sells always go out at 10000. */
  buySlipBps: number;
  /** Take profit: exit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop loss: exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Trailing stop, as a fall from the position's best value; 0 = off. */
  trail: number;
  /** The trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Distinct non-creator buyers that must have traded before the crossing. */
  minBuyers: number;
  /** Net SOL (buys minus sells) over the last flowTrades trades must be at least this. */
  minFlowSol: number;
  /** How many recent trades the flow check looks at. */
  flowTrades: number;
  /** Skip a coin whose creator sold before the crossing. */
  skipCreatorSold: boolean;
  /** Slots to wait after the crossing before buying: the reserve and the price
      must still hold, so a one-trade spike that dumps straight away is skipped. */
  confirmSlots: number;
  /** At confirmation the price must still be at least this share of the crossing price. */
  confirmDip: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most grind positions open at once. */
  maxOpen: number;
  /** Skip the take-profit exit while real SOL is at least this: completion is near. 0 = never ride. */
  rideRqSol: number;
  /** Second buy: once a held position's curve first reaches this real SOL, add addSol. 0 = off. */
  addCrossSol: number;
  /** SOL added on the second crossing. */
  addSol: number;
}

// Settings traded with. Chosen on the dev window with tools/sweep.ts, preferring
// flat regions of the grid over a single best cell.
export const DEFAULT_PARAMS: Params = {
  crossSol: 10,
  stakeSol: 0.05,
  minBuySol: 0.02,
  buySlipBps: 2000,
  takeProfit: 0.25,
  stopLoss: 0.25,
  trail: 0.12,
  trailArm: 0.2,
  maxHold: 6000,
  minBuyers: 8,
  minFlowSol: 1,
  flowTrades: 20,
  skipCreatorSold: true,
  confirmSlots: 120,
  confirmDip: 0.05,
  cooldown: 150,
  maxEntries: 1,
  maxOpen: 5,
  rideRqSol: 0,
  addCrossSol: 20,
  addSol: 0.2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: TapeTrade[];
  crossed: boolean;
  crossSlot: number;
  crossPrice: number;
  prevRqSol: number;
  creatorSold: boolean;
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastValue: number;
  added: boolean;
  addCrossed: boolean;
  prevRqSol: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], crossed: false, crossSlot: 0, crossPrice: 0, prevRqSol: 0, creatorSold: false, entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the tape's last `n` trades. */
  const recentFlow = (t: Tape, n: number): number => {
    let net = 0;
    const start = Math.max(0, t.trades.length - n);
    for (let i = start; i < t.trades.length; i++) {
      const tr = t.trades[i]!;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const distinctBuyers = (t: Tape): number => {
    const s = new Set<string>();
    for (const tr of t.trades) if (tr.buy && tr.user !== t.creator) s.add(tr.user);
    return s.size;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const creatorSoldNow = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          if (t.trades.length > 60) t.trades.splice(0, t.trades.length - 60);
          if (!e.is_buy && e.user === t.creator) {
            t.creatorSold = true;
            creatorSoldNow.add(e.mint);
          }
          traded.add(e.mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      // Exits first: every held position is re-priced from the latest marks.
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = p.rideRqSol > 0 && rqSol >= p.rideRqSol;
        let exit = h.exiting;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && !riding && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && !riding && p.trail > 0 && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && creatorSoldNow.has(mint)) exit = true;
        if (!exit && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = Math.min(p.maxOpen, state.hello.caps.max_open_positions) - state.committedPositionCount();

      // Add-ons: a held position whose curve first reaches the second threshold
      // gets the main stake, while the first buy was only a probe.
      if (p.addCrossSol > 0) {
        for (const mint of traded) {
          if (orders.length >= cap) break;
          const h = held.get(mint);
          if (h === undefined || h.exiting || h.added || pendingByMint.has(mint)) continue;
          const pos = state.positions.get(mint);
          const curve = state.curves.get(mint);
          if (pos === undefined || curve === undefined || curve.complete) continue;
          const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
          const crossedAdd = !h.addCrossed && h.prevRqSol < p.addCrossSol && rqSol >= p.addCrossSol;
          h.prevRqSol = rqSol;
          if (!crossedAdd) continue;
          h.addCrossed = true;
          const t = tapeOf(mint);
          if (t.creatorSold) continue;
          if (recentFlow(t, p.flowTrades) < 0) continue;
          const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
          let amount = Math.min(capSol, p.addSol);
          if (amount > free - tx) amount = free - tx;
          if (amount < p.minBuySol) continue;
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
          free -= amount + tx;
          h.invested += amount;
          h.added = true;
        }
      }

      // Entries: only mints that traded in this batch can have crossed the threshold
      // or changed enough to confirm a crossing.
      for (const mint of traded) {
        if (orders.length >= cap || slotsLeft <= 0) break;
        if (held.has(mint) || pendingByMint.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const t = tapes.get(mint)!;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (!t.crossed && t.prevRqSol < p.crossSol && rqSol >= p.crossSol) {
          t.crossed = true;
          t.crossSlot = now;
          t.crossPrice = price;
        }
        t.prevRqSol = rqSol;
        if (!t.crossed) continue;
        if (now - t.crossSlot < p.confirmSlots) continue;
        if (rqSol < p.crossSol) continue;
        if (price < t.crossPrice * (1 - p.confirmDip)) continue;
        if (t.entries >= p.maxEntries) continue;
        if (now - t.lastExit < p.cooldown) continue;
        if (p.skipCreatorSold && t.creatorSold) continue;
        if (distinctBuyers(t) < p.minBuyers) continue;
        if (recentFlow(t, p.flowTrades) < p.minFlowSol) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastValue: 0, added: false, addCrossed: false, prevRqSol: rqSol });
        t.entries++;
        slotsLeft--;
      }
      // Curves that did not trade this batch keep their last seen reserve; nothing to update.
      return orders;
    },
  };
}
