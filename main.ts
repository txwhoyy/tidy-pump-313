// Pump Sprint: short-window buy-flow momentum scalps on liquid curves.
//
// Entry (all must hold, evaluated on the batch carrying a trade on the mint):
//   - curve at least ~250 slots old (fresh curves are mostly bundled launches
//     that get dumped) with real SOL reserve between 5 and 40 SOL;
//   - recent flow: net buy inflow of at least 2.5 SOL over the last ~45
//     slots, from at least 4 buys by at least 6 distinct wallets;
//   - price up 10%..80% versus roughly 45 slots ago and still within 6% of
//     its recent sample high (rising now, not a rolled-over top).
// Stake is a fixed 0.08 SOL per coin (within the 1%-of-reserve order cap;
// skipped below 0.04 SOL), one round trip per mint for breadth across 20+
// coins, at most 5 open positions and 2 new entries per batch. If breadth
// lags late in the window, flow/age/reserve thresholds relax so the
// 20-coin round-trip guardrail is still banked.
//
// Exit (whole position, first trigger wins), valued at estimated sell
// proceeds after curve fees versus cost:
//   - hard take-profit at +35%;
//   - trailing stop: once value reached +12%, sell on a 6% give-back;
//   - stop-loss at -6%;
//   - time stop after ~600 slots unless up at least 5%; absolute cap 4500;
//   - illiquid-dump exit if the reserve collapses below 1.2 SOL underwater.
//
// Circuit breaker: after -0.5 SOL realized, stakes halve; after -1.0 SOL,
// only minimum-size entries continue until 24 round trips are banked, then
// trading stops. Deterministic: no clock, no randomness, iteration only
// over insertion-ordered maps.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const INITIAL_LAMPORTS = 80_000_000n; // 0.08 SOL first buy
const MIN_BUY_LAMPORTS = 40_000_000n; // 0.04 SOL floor (guardrail needs >= 0.01)
const PROBE_LAMPORTS = 30_000_000n;
const MIN_RESERVE_SOL = 5;
const MAX_RESERVE_SOL = 40;
const MIN_AGE_SLOTS = 250;
const FLOW_WINDOW_SLOTS = 45;
const MIN_NET_FLOW_SOL = 2.5;
const MIN_FLOW_BUYS = 4;
const MIN_FLOW_BUYERS = 6;
const MIN_PRICE_UP = 0.10;
const MAX_PRICE_UP = 0.80;
const NEAR_HIGH = 0.94;
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10000; // exits must land
const TAKE_PROFIT = 1.35;
const TRAIL_ARM = 1.12;
const TRAIL_GIVEBACK = 0.94;
const STOP_LOSS = 0.94;
const TIME_STOP_SLOTS = 600;
const TIME_STOP_MIN_RATIO = 1.05;
const MAX_HOLD_SLOTS = 4500;
const MAX_ENTRIES_PER_BATCH = 2;
const TARGET_ROUND_TRIPS = 24;

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Tape {
  firstSlot: number;
  flow: FlowTrade[];
  samples: { slot: number; price: number }[];
}

interface Held {
  entrySlot: number;
  peakRatio: number;
}

const tapes = new Map<string, Tape>();
const traded = new Set<string>();
const held = new Map<string, Held>();
const entryCost = new Map<string, bigint>();
let realizedLamports = 0n;
let roundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/** Estimated SOL proceeds of selling `tokens` now, after ~125bps curve fees. */
function estProceeds(tokens: bigint, virtualQuote: bigint, virtualToken: bigint): number {
  if (tokens === 0n || virtualToken === 0n) return 0;
  const gross = (Number(tokens) * Number(virtualQuote)) / (Number(virtualToken) + Number(tokens));
  return gross * 0.9875;
}

function flowStats(tape: Tape, slot: number, window: number) {
  let net = 0;
  let buys = 0;
  const buyers = new Set<string>();
  for (const t of tape.flow) {
    if (slot - t.slot > window) continue;
    net += t.buy ? t.sol : -t.sol;
    if (t.buy) {
      buys += 1;
      buyers.add(t.user);
    }
  }
  return { net, buys, buyers: buyers.size };
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const slot = batch.slot;
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        entryCost.set(f.mint, (entryCost.get(f.mint) ?? 0n) + BigInt(f.quote_lamports));
        if (!held.has(f.mint)) {
          held.set(f.mint, { entrySlot: f.slot, peakRatio: 1 });
        }
      } else {
        const cost = entryCost.get(f.mint) ?? 0n;
        if (cost > 0n) {
          realizedLamports += BigInt(f.quote_lamports) - cost;
          entryCost.delete(f.mint);
          roundTrips += 1;
        }
        held.delete(f.mint);
      }
    }

    const touched: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) tapes.set(e.mint, { firstSlot: e.slot, flow: [], samples: [] });
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      let tape = tapes.get(e.mint);
      if (!tape) {
        tape = { firstSlot: e.slot, flow: [], samples: [] };
        tapes.set(e.mint, tape);
      }
      tape.flow.push({ slot: e.slot, buy: e.is_buy, sol: Number(BigInt(e.quote_amount)) / SOL, user: e.user });
      while (tape.flow.length > 0 && slot - tape.flow[0].slot > 150) tape.flow.shift();
      if (tape.flow.length > 500) tape.flow.splice(0, tape.flow.length - 500);
      const curve = state.curves.get(e.mint);
      if (curve) {
        const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const last = tape.samples[tape.samples.length - 1];
        if (price > 0 && (!last || slot - last.slot >= 10)) {
          tape.samples.push({ slot, price });
          if (tape.samples.length > 80) tape.samples.shift();
        }
      }
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
    }

    const pendingMints = new Set<string>();
    const pendingBuyCost = new Map<string, bigint>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') {
        pendingBuyCost.set(p.order.mint, (pendingBuyCost.get(p.order.mint) ?? 0n) + BigInt(p.order.quote_lamports));
      }
    }

    // --- exits first
    const exiting = new Set<string>();
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const info = held.get(mint) ?? { entrySlot: slot, peakRatio: 1 };
      held.set(mint, info);
      const cost = Number(pos.cost_lamports);
      if (cost <= 0) continue;
      const ratio = estProceeds(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves) / cost;
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      const heldSlots = slot - info.entrySlot;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const exit =
        ratio >= TAKE_PROFIT ||
        (info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio * TRAIL_GIVEBACK) ||
        ratio <= STOP_LOSS ||
        (heldSlots >= TIME_STOP_SLOTS && ratio < TIME_STOP_MIN_RATIO) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (reserveSol < 1.2 && ratio < 1);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        exiting.add(mint);
        pendingMints.add(mint);
      }
    }

    const breaker = realizedLamports <= -1_000_000_000n;
    if (breaker && roundTrips >= TARGET_ROUND_TRIPS) return orders;
    const scale = breaker ? 0n : realizedLamports <= -500_000_000n ? 2n : 1n;
    const initialTarget = breaker ? PROBE_LAMPORTS : INITIAL_LAMPORTS / scale;
    const minBuy = breaker ? PROBE_LAMPORTS : MIN_BUY_LAMPORTS;

    // --- new entries
    const relax = roundTrips + state.positions.size < 20 && batch.seq > 20000;
    const minNet = relax ? 0.3 : MIN_NET_FLOW_SOL;
    const minAge = relax ? 100 : MIN_AGE_SLOTS;
    const minReserve = relax ? 1.5 : MIN_RESERVE_SOL;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    let entries = 0;
    for (const mint of touched) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (entries >= MAX_ENTRIES_PER_BATCH || slotsFree <= 0) break;
      if (traded.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      const tape = tapes.get(mint);
      const curve = state.curves.get(mint);
      if (!tape || !curve || curve.complete) continue;
      if (slot - tape.firstSlot < minAge) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      if (reserveSol < minReserve || reserveSol > MAX_RESERVE_SOL) continue;
      const flow = flowStats(tape, slot, FLOW_WINDOW_SLOTS);
      if (flow.net < minNet || flow.buys < MIN_FLOW_BUYS || flow.buyers < MIN_FLOW_BUYERS) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || tape.samples.length < 2) continue;
      let ref = tape.samples[0];
      for (const s of tape.samples) {
        if (Math.abs(slot - FLOW_WINDOW_SLOTS - s.slot) < Math.abs(slot - FLOW_WINDOW_SLOTS - ref.slot)) ref = s;
      }
      if (slot - ref.slot < 25) continue;
      const up = price / ref.price - 1;
      if (up < MIN_PRICE_UP || up > MAX_PRICE_UP) continue;
      let peak = 0;
      for (const s of tape.samples) if (slot - s.slot <= 150 && s.price > peak) peak = s.price;
      if (peak > 0 && price < peak * NEAR_HIGH) continue;
      const cap = state.maxBuyLamports(mint);
      const amount = cap < initialTarget ? cap : initialTarget;
      if (amount < minBuy || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      traded.add(mint);
      held.set(mint, { entrySlot: slot, peakRatio: 1 });
      free -= amount + tx;
      slotsFree -= 1;
      entries += 1;
    }
    return orders;
  },
});
