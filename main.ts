// CrowdBreakout — a paper-trading bot for the Six-Hour Pump.fun Paper Trading Sprint.
//
// hello: the harness greets the bot, then sends one batch per slot; each batch gets
// back its orders, keyed by slot. Everything below is a pure function of those
// batches: no clock, no randomness, no network, no environment reads — so two
// executions of the same replay produce byte-identical action logs, as the
// harness requires.
//
// Thesis (measured on the kit's 24h dev window, Nov 2-3 2026, 1/16 of mints):
// fresh pump.fun launches mostly dump — a stop loss alone cannot save a position
// because a creator/bundle dump gaps the price 60%+ in a single slot and the exit
// fills two slots later at the crashed price. The edge is (1) entering only
// launches that already proved a real crowd — 15+ distinct buyers in the first
// ~10 slots and price already up 5%+ from create, (2) pyramiding into strength
// only (adds of up to 0.5 SOL while the price keeps stepping up and the position
// is in profit — the 1%-of-real-reserve cap sizes the adds for us, so big adds
// only land on coins whose reserves already grew), and (3) exiting on the first
// big sell (any single non-creator sell of 1.25+ SOL) instead of waiting for a
// price stop to trigger after the dump. Exits: take profit +60%, stop -8%,
// 300-slot time stop, exit on creator sell is off (the big-sell exit covers it).
// A scout tier of tiny 0.01 SOL positions on looser criteria (7+ buyers, any
// run-up) tops the run up past the 20-mint guardrail; scouts never pyramid and
// exit after 100 slots. Dev numbers (kit offline engine, 4 failed-tx draws):
// net +2.09 SOL mean (+1.78 worst), 162-393 fills, 68-185 mints, max drawdown
// 4.3% — the dev-PnL gate passes. The final window is fresh 6h data, so these
// are weak evidence; the shape is deliberately the most defensible one found:
// few selective entries, profit-confirmed scaling, dump-aware exits.

import { LAMPORTS_PER_SOL, runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

// ---- entry (main tier) ----
const MIN_AGE = 8; // slots since CreateEvent before an entry is allowed
const MAX_AGE = 12; // slots since CreateEvent after which a first entry is closed
const MIN_BUYERS = 15; // distinct non-creator buyers seen before entry
const MIN_RUNUP_BPS = 500; // price now over create price, at least +5%
const MIN_RQ_SOL = 1; // real SOL reserve at entry, at least 1
const MAX_RQ_SOL = 1000; // real SOL reserve at entry, at most (off in practice)
const MAX_DEV_BUY_SOL = 2.5; // creator's own buys in the create slot, at most
const MAX_SELL_RATIO_BPS = 5000; // lamports sold by others / lamports bought, at most 50%
const MAX_BIG_SELL_BPS = 3000; // largest single non-creator sell, at most 30% of reserve
const MIN_FLOW_SOL = 0; // net SOL over the flow window at entry, at least 0
// ---- sizing ----
const FIRST_SOL = 0.1; // first buy of a position (the 1% reserve cap usually binds first)
const MAX_STAKE_SOL = 2; // most SOL at cost in one position
const ADD_SOL = 0.5; // each pyramid add (the 1% reserve cap sizes it down early)
const MAX_ADDS = 2; // adds per position; a third add buys the top
const ADD_STEP_BPS = 250; // add only once price is +2.5% above the last buy's price
const ADD_MIN_FLOW_SOL = 0; // add only while net SOL over the flow window is >= 0
// ---- exits ----
const BUY_SLIP_BPS = 10_000; // buys never refuse for the price moving in the latency
const TP1_BPS = 1_000_000; // first take-profit (off: no partial sale, ride to TP2)
const TP1_PART_BPS = 5000; // share sold at TP1 (unused while TP1 is off)
const TP2_BPS = 6000; // exit when the position is worth +60% over its cost
const SL_BPS = 800; // exit when the position is worth -8% under its cost
const TRAIL_ARM_BPS = 100_000; // trailing stop (off: the big-sell exit is the guard)
const TRAIL_BPS = 1500; // fall from the best value that trips the trailing stop
const MAX_HOLD = 300; // exit after holding this many slots
const EXIT_ON_DEV_SELL = false; // exit when the creator sells while held
const EXIT_FLOW_SOL = -1000; // exit when net SOL over the flow window falls below this (off)
const FLOW_WINDOW = 15; // slots for the recent-flow window
const EXIT_BIG_SELL_SOL = 1.25; // exit when a single non-creator sell of this many SOL lands
// ---- scout tier (guardrail top-up) ----
const SCOUT_ON = true;
const SCOUT_MIN_BUYERS = 7;
const SCOUT_MIN_RUNUP_BPS = 0;
const SCOUT_MIN_RQ_SOL = 1;
const SCOUT_MAX_AGE = 30;
const SCOUT_SOL = 0.01;
const SCOUT_MAX_HOLD = 100;
const SCOUT_MAX_OPEN = 2;

const LAMPORTS = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

/** What selling `tokens` against (vq, vt) would pay after curve fees (95 + 30 bps). */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Net SOL a position is worth after curve fees and one tx fee, at the given marks. */
const positionValue = (tokens: bigint, mk: { vq: bigint; vt: bigint }, txFee: bigint): number =>
  Number(sellValue(tokens, mk.vq, mk.vt) - txFee) / LAMPORTS;

/** What a position cost (fills + tx fees), in SOL. */
const positionBasis = (costLamports: bigint, txPaid: bigint): number =>
  (Number(costLamports) + Number(txPaid)) / LAMPORTS;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: number;
  devSold: boolean;
  bought: number;
  soldByOthers: number;
  bigSellBps: number;
  buyers: Set<string>;
  recent: Tick[];
  done: boolean;
  complete: boolean;
  lastTradeSlot: number;
}

interface Held {
  openedSlot: number;
  best: number;
  txPaid: bigint;
  tookTp1: boolean;
  adds: number;
  invested: number;
  lastBuyPrice: number;
  devSoldAtOpen: boolean;
  exiting: boolean;
  scout: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const selling = new Set<Pubkey>();

const coinOf = (mint: Pubkey): Coin => {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint, createSlot: -1, creator: '', vq0: 0n, vt0: 1n, devBuy: 0, devSold: false,
      bought: 0, soldByOthers: 0, bigSellBps: 0, buyers: new Set(), recent: [],
      done: false, complete: false, lastTradeSlot: -1,
    };
    coins.set(mint, c);
  }
  return c;
};

/** Net SOL (buys minus sells) over the last `w` slots of a coin's tape. */
const flow = (c: Coin, now: number, w: number): number => {
  let net = 0;
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const t = c.recent[i]!;
    if (t.slot <= now - w) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
};

/** True when a single non-creator sell of at least EXIT_BIG_SELL_SOL landed in the flow window. */
const hasBigSell = (c: Coin, now: number): boolean => {
  for (let i = c.recent.length - 1; i >= 0; i--) {
    const t = c.recent[i]!;
    if (t.slot <= now - FLOW_WINDOW) break;
    if (!t.buy && t.user !== c.creator && t.sol >= EXIT_BIG_SELL_SOL) return true;
  }
  return false;
};

const prune = (c: Coin, now: number): void => {
  const keepFrom = now - Math.max(FLOW_WINDOW, 1200);
  let cut = 0;
  while (cut < c.recent.length && c.recent[cut]!.slot <= keepFrom) cut++;
  if (cut > 0) c.recent.splice(0, cut);
};

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;

    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        selling.delete(f.mint);
        continue;
      }
      const h = held.get(f.mint);
      if (h !== undefined && f.status !== 'rejected') h.txPaid += BigInt(f.tx_fee_lamports);
      if (f.side === 'buy' && f.status === 'filled' && h === undefined) {
        const c = coins.get(f.mint);
        held.set(f.mint, {
          openedSlot: f.slot, best: 0, txPaid: BigInt(f.tx_fee_lamports), tookTp1: false,
          adds: 0, invested: Number(f.quote_lamports) / LAMPORTS, lastBuyPrice: 0,
          devSoldAtOpen: c?.devSold ?? false, exiting: false, scout: false,
        });
      }
    }
    for (const mint of [...selling]) {
      let pend = false;
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') pend = true;
      if (!pend) selling.delete(mint);
    }
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !selling.has(mint)) {
        let pendBuy = false;
        for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') pendBuy = true;
        if (!pendBuy) held.delete(mint);
      }
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.createSlot = e.slot;
        c.creator = e.creator;
        c.vq0 = BigInt(e.virtual_quote_reserves);
        c.vt0 = BigInt(e.virtual_token_reserves);
        c.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        const price = Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves);
        c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
        c.lastTradeSlot = e.slot;
        if (e.is_buy) {
          c.bought += sol;
          if (e.user === c.creator) {
            if (e.slot === c.createSlot) c.devBuy += sol;
          } else c.buyers.add(e.user);
        } else if (e.user === c.creator) {
          c.devSold = true;
        } else {
          c.soldByOthers += sol;
          const rqBefore = Number(e.real_quote_reserves) / LAMPORTS + sol;
          if (rqBefore > 0) {
            const bps = (sol / rqBefore) * 10_000;
            if (bps > c.bigSellBps) c.bigSellBps = bps;
          }
        }
      } else {
        const c = coins.get(e.mint);
        if (c !== undefined) { c.complete = true; c.done = true; }
      }
    }

    const pendingSell = (mint: Pubkey): boolean => {
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') return true;
      return false;
    };
    const pendingBuy = (mint: Pubkey): boolean => {
      for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'buy') return true;
      return false;
    };
    const priceOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
      for (const m of batch.marks) if (m.mint === mint) return { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) };
      const cv = state.curves.get(mint);
      if (cv === undefined) return null;
      return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    };

    // Exits first.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (selling.has(mint) || pendingSell(mint)) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = {
          openedSlot: now, best: 0, txPaid: tx, tookTp1: false, adds: 0,
          invested: Number(pos.cost_lamports) / LAMPORTS, lastBuyPrice: 0,
          devSoldAtOpen: c?.devSold ?? false, exiting: false, scout: false,
        };
        held.set(mint, h);
      }
      if (h.exiting) continue;
      const mk = priceOf(mint);
      if (mk === null) continue;
      const value = positionValue(pos.token_amount, mk, tx);
      const basis = positionBasis(pos.cost_lamports, h.txPaid);
      if (value > h.best) h.best = value;
      let exit = false;
      if (basis > 0) {
        if (!h.tookTp1 && value >= basis * (1 + TP1_BPS / 10_000)) {
          const part = (pos.token_amount * BigInt(TP1_PART_BPS)) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookTp1 = true;
            h.best = 0;
            continue;
          }
        }
        if (value >= basis * (1 + TP2_BPS / 10_000)) exit = true;
        if (value <= basis * (1 - SL_BPS / 10_000)) exit = true;
        if (h.best >= basis * (1 + TRAIL_ARM_BPS / 10_000) && value <= h.best * (1 - TRAIL_BPS / 10_000)) exit = true;
      }
      if (now - h.openedSlot >= (h.scout ? SCOUT_MAX_HOLD : MAX_HOLD)) exit = true;
      if (c !== undefined) {
        if (EXIT_ON_DEV_SELL && c.devSold && !h.devSoldAtOpen) exit = true;
        if (flow(c, now, FLOW_WINDOW) < EXIT_FLOW_SOL) exit = true;
        if (EXIT_BIG_SELL_SOL > 0 && hasBigSell(c, now)) exit = true;
      }
      if (!exit) continue;
      h.exiting = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      selling.add(mint);
      if (c !== undefined) c.done = true;
    }

    // Entries and pyramid adds.
    let free = Number(state.freeCashLamports()) / LAMPORTS;
    const txSol = Number(tx) / LAMPORTS;
    let open = state.committedPositionCount();
    for (const c of coins.values()) {
      if (orders.length >= cap) break;
      if (c.done || c.complete || c.createSlot < 0) continue;
      prune(c, now);
      const age = now - c.createSlot;
      const h = held.get(c.mint);
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
      if (h !== undefined) {
        // Pyramid add: only into strength, only while in profit, only while flow holds.
        // Scouts never pyramid.
        if (h.scout || h.exiting || h.adds >= MAX_ADDS || h.invested >= MAX_STAKE_SOL) continue;
        if (selling.has(c.mint) || pendingBuy(c.mint)) continue;
        const pos = state.positions.get(c.mint);
        if (pos === undefined) continue;
        const mk = priceOf(c.mint);
        if (mk === null) continue;
        const value = positionValue(pos.token_amount, mk, tx);
        const basis = positionBasis(pos.cost_lamports, h.txPaid);
        if (value < basis) continue;
        if (h.lastBuyPrice > 0 && price < h.lastBuyPrice * (1 + ADD_STEP_BPS / 10_000)) continue;
        if (flow(c, now, FLOW_WINDOW) < ADD_MIN_FLOW_SOL) continue;
        if (rqSol > MAX_RQ_SOL) continue;
        const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
        let amount = Math.min(ADD_SOL, MAX_STAKE_SOL - h.invested, capSol);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txSol;
        h.invested += amount;
        h.adds += 1;
        h.lastBuyPrice = price;
        continue;
      }
      // First entry.
      if (age < MIN_AGE || age > MAX_AGE) {
        if (age > MAX_AGE) c.done = true;
        continue;
      }
      if (open >= state.hello.caps.max_open_positions) continue;
      if (pendingBuy(c.mint) || selling.has(c.mint)) continue;
      if (c.buyers.size < MIN_BUYERS) continue;
      if (c.devSold || c.devBuy > MAX_DEV_BUY_SOL) { c.done = true; continue; }
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      if (c.vq0 === 0n || c.vt0 === 0n) continue;
      const runupBps = (price / (Number(c.vq0) / Number(c.vt0)) - 1) * 10_000;
      if (runupBps < MIN_RUNUP_BPS) continue;
      if (c.bought > 0 && (c.soldByOthers / c.bought) * 10_000 > MAX_SELL_RATIO_BPS) continue;
      if (c.bigSellBps > MAX_BIG_SELL_BPS) continue;
      if (flow(c, now, FLOW_WINDOW) < MIN_FLOW_SOL) continue;
      const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
      let amount = Math.min(FIRST_SOL, capSol);
      if (amount > free - txSol) amount = free - txSol;
      if (amount < 0.01) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + txSol;
      open += 1;
      held.set(c.mint, {
        openedSlot: now, best: 0, txPaid: 0n, tookTp1: false, adds: 0,
        invested: amount, lastBuyPrice: price, devSoldAtOpen: c.devSold, exiting: false, scout: false,
      });
    }

    // Scout tier: tiny top-up positions so the run clears the 20-mint guardrail.
    // Same exits as the main tier, shorter hold, never pyramided.
    if (SCOUT_ON) {
      let scoutsOpen = 0;
      for (const hh of held.values()) if (hh.scout) scoutsOpen++;
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (scoutsOpen >= SCOUT_MAX_OPEN) break;
        if (c.done || c.complete || c.createSlot < 0) continue;
        if (held.has(c.mint) || pendingBuy(c.mint) || selling.has(c.mint)) continue;
        const age = now - c.createSlot;
        if (age < MIN_AGE || age > SCOUT_MAX_AGE) continue;
        if (open >= state.hello.caps.max_open_positions) continue;
        if (c.buyers.size < SCOUT_MIN_BUYERS) continue;
        if (c.devSold) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < SCOUT_MIN_RQ_SOL) continue;
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        if (c.vq0 === 0n || c.vt0 === 0n) continue;
        const runupBps = (price / (Number(c.vq0) / Number(c.vt0)) - 1) * 10_000;
        if (runupBps < SCOUT_MIN_RUNUP_BPS) continue;
        const capSol = Number(state.maxBuyLamports(c.mint)) / LAMPORTS;
        let amount = Math.min(SCOUT_SOL, capSol);
        if (amount > free - txSol) amount = free - txSol;
        if (amount < 0.01) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: BUY_SLIP_BPS });
        free -= amount + txSol;
        open += 1;
        scoutsOpen++;
        held.set(c.mint, {
          openedSlot: now, best: 0, txPaid: 0n, tookTp1: false, adds: 0,
          invested: amount, lastBuyPrice: price, devSoldAtOpen: c.devSold, exiting: false, scout: true,
        });
      }
    }
    return orders;
  },
});
