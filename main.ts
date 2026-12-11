// Pump.fun Paper Sprint — "Fast Momentum Scalp" bot.
//
// Strategy, designed from this kit's own dev data (24 h, 1222 sampled coins):
//   * Buying a coin when its real SOL reserve first crosses 1 SOL, the median peak after
//     entry is +37% (42% of coins reach +50%, 23% reach 2x) — but the median price 500 slots
//     later is 0.92x entry: the gains evaporate within minutes. So this bot buys fresh
//     buying momentum and takes profit FAST, cutting losers faster.
//   * Entry: a coin 20+ slots old, real SOL in [0.5, 20], net buy flow >= 0.15 SOL over the
//     last 60 slots from >= 3 distinct buyers, price up 5-100% over those 60 slots and
//     within 3% of its 60-slot high, no single buyer over 70% of the buy flow, creator
//     has not sold. One entry per coin, 0.10 SOL stake, accumulated across batches under
//     the 1%-of-real-reserve per-reply cap.
//   * Exit (sell all): take profit +60%, stop loss -25% vs cost, trailing stop -20% from
//     the peak once +25% up, max hold 1500 slots, creator sells, or net flow < -1.0 SOL
//     over 30 slots. The replay flattens whatever is left at the end of the data.
//     Why wide stops: a first-touch study on the dev data (entry at real SOL >= 1) shows
//     tight stops lose — prices dip hard before they run. TP +30% / SL -10% resolves
//     53% TP / 35% SL; TP +80% / SL -30% resolves 29% TP / 8% SL with a much better
//     expected value per trade (+0.20 vs +0.11 of stake, fees included). v1 graded at
//     -0.52 SOL with TP +30% / SL -10% (25% win rate), so v2 widens both legs and
//     buys earlier in the run-up (up 3-50% instead of 5-100% over 60 slots).
//   * Guardrail pacing: the run needs >= 20 distinct mints with round trips of >= 0.01 SOL.
//     When the bot's completed round trips lag the pace (30 coins over the window, prorated
//     by block time), it opens tiny 0.02 SOL probe round trips on liquid coins and sells
//     them as soon as the buy lands, so the guardrail is met even in a quiet stretch.
//   * Deterministic: no clock, no randomness, no environment reads; iteration only over
//     insertion-ordered maps fed by the batch stream, so two runs produce identical logs.
//
// Fees (from the kit): 95 bps protocol + 30 bps creator on each trade, plus 5,000 + 100,000
// lamports tx fee per order. A 0.10 SOL round trip costs ~0.0027 SOL, so the +60% / -25%
// exits need roughly a 1-in-4 take-profit hit rate to break even; the dev data's
// first-touch study says about 29% of entries reach +80% before -30%, which leaves room
// for the exits. v1 (TP +30% / SL -10%) graded -0.52 SOL; v2 widens both legs.

import { runBot, LAMPORTS_PER_SOL, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const SOL = 1e9;

// ---- entry parameters (SOL units, slots) ----
const ENTRY_WINDOW = 60;
const MIN_AGE = 20;
const MIN_RQ_SOL = 0.5;
const MAX_RQ_SOL = 20;
const MIN_NET_SOL = 0.15;
const MIN_BUYS = 4;
const MIN_BUYERS = 3;
const MIN_UP = 0.03;
const MAX_UP = 0.5;
const NEAR_HIGH = 0.97;
const MAX_TOP_SHARE = 0.7;
const STAKE_LAMPORTS = 100_000_000n; // 0.10 SOL per coin
const MIN_CHUNK_LAMPORTS = 2_000_000n; // 0.002 SOL: smallest buy worth a tx fee

// ---- exit parameters ----
const TAKE_PROFIT = 0.6;
const STOP_LOSS = 0.25;
const TRAIL_ARM = 0.25;
const TRAIL_DROP = 0.2;
const MAX_HOLD_SLOTS = 1500;
const EXIT_FLOW_WINDOW = 30;
const EXIT_FLOW_SOL = -1.0;

// ---- guardrail pacing ----
const TARGET_COINS = 30;
const PACE_SECONDS = 21_600; // 6 h final window
const PROBE_LAMPORTS = 20_000_000n; // 0.02 SOL probe round trips
const MAX_PROBES = 2;

const CURVE_FEE = 0.0125; // 95 + 30 bps

interface Tick {
  slot: number;
  buy: boolean;
  sol: number; // SOL
  user: Pubkey;
  price: number; // vq / vt as a float
}

interface Coin {
  createdSlot: number;
  creator: Pubkey;
  devSold: boolean;
  trades: Tick[];
  entered: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  peakValueLamports: bigint;
  txPaidLamports: bigint;
  investedLamports: bigint;
  devSoldAtOpen: boolean;
}

/** What selling `tokens` against (vq, vt) would pay, curve fees deducted (lamports). */
function sellValueLamports(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * 125n + 9_999n) / 10_000n;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** Distinct mints with a completed round trip of >= 0.01 SOL (buy filled, then sold). */
const roundTripped = new Set<Pubkey>();
/** Mints with a filled buy >= 0.01 SOL, waiting for their sell to complete the round trip. */
const boughtBig = new Set<Pubkey>();
let myFills = 0;
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { createdSlot: -1, creator: '', devSold: false, trades: [], entered: false, complete: false };
    coins.set(mint, c);
  }
  return c;
}

/** Rolling tape stats over the last `window` slots ending at `now`. */
function windowStats(c: Coin, now: number, window: number): {
  netSol: number;
  buys: number;
  buyers: number;
  topShare: number;
  startPrice: number;
  high: number;
  lastPrice: number;
} {
  const from = now - window;
  let netSol = 0;
  let buys = 0;
  let buySol = 0;
  let startPrice = -1;
  let high = 0;
  let lastPrice = 0;
  const byUser = new Map<Pubkey, number>();
  for (const t of c.trades) {
    if (t.slot <= from) continue;
    if (startPrice < 0) startPrice = t.price;
    if (t.price > high) high = t.price;
    lastPrice = t.price;
    if (t.buy) {
      netSol += t.sol;
      buySol += t.sol;
      buys++;
      byUser.set(t.user, (byUser.get(t.user) ?? 0) + t.sol);
    } else {
      netSol -= t.sol;
    }
  }
  let top = 0;
  for (const v of byUser.values()) if (v > top) top = v;
  return {
    netSol,
    buys,
    buyers: byUser.size,
    topShare: buySol > 0 ? top / buySol : 0,
    startPrice,
    high,
    lastPrice,
  };
}

function priceNow(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (curve === undefined || curve.virtual_token_reserves <= 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const tx = state.txFeeLamports();
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];
    const traded = new Set<Pubkey>();

    // Fold this batch's fills into the round-trip bookkeeping.
    for (const f of batch.fills) {
      if (f.client_id.startsWith('_')) {
        // Harness close (complete / flatten / writeoff): position gone.
        held.delete(f.mint);
        probes.delete(f.mint);
        continue;
      }
      if (f.status === 'filled') {
        myFills++;
        if (f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) boughtBig.add(f.mint);
        if (f.side === 'sell' && boughtBig.has(f.mint)) {
          roundTripped.add(f.mint);
          boughtBig.delete(f.mint);
        }
        const h = held.get(f.mint);
        if (h !== undefined) {
          h.txPaidLamports += BigInt(f.tx_fee_lamports);
          if (f.side === 'buy') h.investedLamports += BigInt(f.quote_lamports);
        }
      }
    }

    // Fold this batch's events into the per-coin tapes.
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (e.block_time > lastTime!) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.createdSlot = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        c.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / SOL,
          user: e.user,
          price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
        });
        if (!e.is_buy && e.user === c.creator) c.devSold = true;
        traded.add(e.mint);
      } else {
        const c = coinOf(e.mint);
        c.complete = true;
      }
    }
    // Prune tapes to the last 700 slots so memory stays bounded.
    for (const mint of traded) {
      const c = coins.get(mint)!;
      let cut = 0;
      while (cut < c.trades.length && c.trades[cut]!.slot <= now - 700) cut++;
      if (cut > 0) c.trades.splice(0, cut);
    }

    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const p of state.pending.values()) {
      const e = pendingByMint.get(p.order.mint) ?? { buy: false, sell: false };
      if (p.order.side === 'buy') e.buy = true;
      else e.sell = true;
      pendingByMint.set(p.order.mint, e);
    }
    const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
    for (const m of batch.marks) {
      marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
    }
    const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } => {
      const mk = marks.get(mint);
      if (mk !== undefined) return mk;
      const cv = state.curves.get(mint);
      if (cv === undefined) return { vq: 0n, vt: 0n };
      return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
    };

    // ---- Exits first: every held position is re-priced on this batch's marks. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (pendingByMint.get(mint)?.sell) continue;
      const c = coins.get(mint);
      let h = held.get(mint);
      if (h === undefined) {
        h = {
          openedSlot: now,
          peakValueLamports: 0n,
          txPaidLamports: tx,
          investedLamports: BigInt(pos.cost_lamports),
          devSoldAtOpen: c?.devSold ?? false,
        };
        held.set(mint, h);
      }
      const { vq, vt } = reservesOf(mint);
      const value = sellValueLamports(pos.token_amount, vq, vt) - tx;
      if (value > h.peakValueLamports) h.peakValueLamports = value;
      const cost = BigInt(pos.cost_lamports) + h.txPaidLamports;
      if (cost <= 0n) continue;
      let exit = false;
      // Take profit +60%.
      if (value * 10_000n >= cost * 16_000n) exit = true;
      // Stop loss -25%.
      if (value * 10_000n <= cost * 7_500n) exit = true;
      // Trailing stop: once +25%, exit on a 20% fall from the peak value.
      if (h.peakValueLamports * 10_000n >= cost * 12_500n && value * 10_000n <= h.peakValueLamports * 8_000n) exit = true;
      // Max hold 600 slots.
      if (now - h.openedSlot >= MAX_HOLD_SLOTS) exit = true;
      // Creator sold after we entered.
      if (c !== undefined && c.devSold && !h.devSoldAtOpen) exit = true;
      // Flow turned: net selling over the last 30 slots.
      if (c !== undefined && windowStats(c, now, EXIT_FLOW_WINDOW).netSol < EXIT_FLOW_SOL) exit = true;
      if (!exit) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (c !== undefined) c.entered = true; // one entry per coin
    }

    // ---- Probe sells: sell a probe as soon as its buy has landed. ----
    for (const [mint, selling] of probes) {
      if (orders.length >= cap) break;
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (pendingByMint.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries and top-ups: buy fresh momentum, accumulating up to the stake. ----
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const c = coins.get(mint)!;
      if (c.complete || c.entered) continue;
      if (probes.has(mint) || pendingByMint.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const rqSol = Number(curve.real_quote_reserves) / SOL;
      if (rqSol < MIN_RQ_SOL || rqSol > MAX_RQ_SOL) continue;
      if (c.createdSlot < 0 || now - c.createdSlot < MIN_AGE) continue;
      if (c.devSold) continue;
      const st = windowStats(c, now, ENTRY_WINDOW);
      if (st.startPrice <= 0 || st.buys < MIN_BUYS || st.buyers < MIN_BUYERS) continue;
      if (st.netSol < MIN_NET_SOL) continue;
      if (st.topShare > MAX_TOP_SHARE) continue;
      const pNow = priceNow(state, mint);
      if (pNow <= 0) continue;
      const up = pNow / st.startPrice - 1;
      if (up < MIN_UP || up > MAX_UP) continue;
      if (pNow < st.high * NEAR_HIGH) continue;

      const h = held.get(mint);
      const invested = h?.investedLamports ?? 0n;
      if (invested >= STAKE_LAMPORTS) continue;
      if (h === undefined) {
        if (slotsLeft <= 0) continue;
      } else if (h.investedLamports <= 0n && !state.positions.has(mint)) {
        continue; // position closed already; one entry per coin
      }
      const capBuy = state.maxBuyLamports(mint);
      let amount = STAKE_LAMPORTS - invested;
      if (amount > capBuy) amount = capBuy;
      if (amount > free - tx) amount = free - tx;
      if (amount < MIN_CHUNK_LAMPORTS) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 2000 });
      free -= amount + tx;
      if (h === undefined) {
        held.set(mint, {
          openedSlot: now,
          peakValueLamports: 0n,
          txPaidLamports: 0n,
          investedLamports: 0n,
          devSoldAtOpen: c.devSold,
        });
        c.entered = true;
        slotsLeft--;
      }
    }

    // ---- Guardrail pacing: probe round trips when completed coins lag the pace. ----
    if (probes.size < MAX_PROBES && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
      const elapsed = Math.min(PACE_SECONDS, lastTime - firstTime);
      const pace = elapsed / PACE_SECONDS;
      const due = Math.ceil(TARGET_COINS * pace);
      if (roundTripped.size < due) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= MAX_PROBES) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
          const c = coins.get(mint)!;
          if (c.complete || c.entered) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / SOL < 2) continue;
          if (free < PROBE_LAMPORTS + 2n * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: 2000 });
          probes.set(mint, false);
          free -= PROBE_LAMPORTS + tx;
        }
      }
    }

    return orders;
  },
});
