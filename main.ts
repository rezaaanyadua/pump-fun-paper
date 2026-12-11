// pump-fun-paper: a paper-trading bot for the pump.fun bonding-curve replay
// (agent-fun/replay/v2). No real money moves anywhere: the harness hands the bot
// a forward replay of real Solana chain data and 10 paper SOL, and the bot's
// only job is to finish the replay holding more SOL than it started with.
//
// Strategy in one paragraph ("sprint trend"): watch every new bonding curve's
// tape of real trades. Buy a little when a curve that is old enough to have
// shaken off its launch dump shows broad, accelerating buy pressure — several
// distinct buyers, net SOL flowing in, price rising and sitting near its
// recent high. Add-ons were tried and left off: on the dev window, adding
// into a rise bought the top more often than it rode a runner, so each
// position is one small first buy. Sell the whole position on the first of: a stop loss,
// a trailing stop once the position has run up, the tape turning into net
// selling, a single whale dump, or a time limit. Tiny probe round trips keep
// the run above the competition's guardrail (at least 20 coins traded) when
// the trend signal goes quiet.
//
// Everything is deterministic: no clock, no environment, no randomness, and
// iteration only over insertion-ordered maps fed by the batch stream, so two
// runs of the same replay produce the same action log byte for byte.
//
// Run by the grader as `node /bot/main.ts` (Node 22.18+ strips the types).

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
// Curve fee on a trade: protocol 95 bps + creator 30 bps = 1.25%.
const CURVE_FEE = 0.0125;
const SOL = (n: number): bigint => BigInt(Math.floor(n * LAMPORTS));

// ------------------------------------------------------------------ tuning

const CFG = {
  // Entry: tape window and signal thresholds.
  windowSlots: 50,
  minAgeSlots: 600,
  minTradesInWindow: 8,
  minBuysInWindow: 5,
  minBuyersInWindow: 5,
  minNetInflowSol: 2,
  minPriceRise: 0.1,
  maxPriceRise: 2.0,
  minNearHigh: 0.95,
  maxTopBuyerShare: 0.55,
  // Curve size at entry, in real SOL sitting in the curve.
  minRealSol: 2,
  maxRealSol: 60,
  // Sizing (SOL).
  firstBuySol: 0.05,
  addBuySol: 0.12,
  maxInvestedSol: 0.3,
  minBuySol: 0.01,
  // Add-ons are off: on this window, adding into a rise bought the top more
  // often than it rode a runner, so each position is a single first buy.
  maxAdds: 0,
  // Exits.
  stopLoss: 0.1, // sell when value < cost * (1 - stopLoss)
  trailArm: 0.1, // trailing stop arms once peak >= cost * (1 + trailArm)
  trailDrop: 0.35, // ... then sell when value < peak * (1 - trailDrop)
  fadeWindowSlots: 25,
  fadeNetSol: -1, // sell when net flow over the fade window is below this
  whaleSellSol: 10, // sell when one recorded sell is at least this big
  maxHoldSlots: 1500,
  holdAnywayGain: 0.15, // the time limit does not apply while up this much
  cooldownSlots: 200,
  maxEntriesPerCoin: 2,
  buySlippageBps: 2000,
  sellSlippageBps: 10_000,
  // How many trend positions may be open at once; the last open-position
  // slot is kept for guardrail probes.
  maxTrendPositions: 4,
  // Guardrail pacing: the run must end with a round trip of >= 0.01 SOL on
  // at least 20 coins. When fills or coins lag the pace, open a tiny probe
  // round trip (buy probeSol, sell it as soon as the buy lands).
  paceSeconds: 14_400,
  targetCoins: 25,
  targetFills: 200,
  probeSol: 0.01,
  maxProbes: 1,
  probeMinRealSol: 3,
};

// ------------------------------------------------------------------ tape

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number; // virtual quote per virtual token, at this trade
}

interface Tape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Open {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  adds: number;
  filled: boolean;
  exiting: boolean;
  lastBuyPrice: number;
  lastValueSol: number;
}

/** Price of a curve from its virtual reserves (quote per token). */
function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

/** What a token balance is worth if sold now, in SOL, after curve + tx fees. */
function valueOf(tokens: bigint, vq: bigint, vt: bigint, txFeeSol: number): number {
  const t = Number(tokens);
  if (t <= 0 || vt === 0n) return 0;
  const gross = (t * Number(vq)) / (Number(vt) + t) / LAMPORTS;
  return gross * (1 - CURVE_FEE) - txFeeSol;
}

/** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
function netFlow(t: Tape, now: number, w: number): number {
  let net = 0;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

/**
 * The entry signal: broad, accelerating buy pressure on a curve that is old
 * enough and sized right. Returns true only when every check passes.
 */
function entrySignal(t: Tape, now: number, realSol: number): boolean {
  if (realSol < CFG.minRealSol || realSol > CFG.maxRealSol) return false;
  if (t.createdSlot === null || now - t.createdSlot < CFG.minAgeSlots) return false;
  const from = now - CFG.windowSlots;
  const mid = now - CFG.windowSlots / 2;
  let buys = 0;
  let trades = 0;
  let buySol = 0;
  let sellSol = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  const byBuyer = new Map<string, number>();
  for (const tr of t.trades) {
    if (tr.slot <= from) {
      startPrice = tr.price;
      continue;
    }
    trades++;
    if (startPrice < 0) startPrice = tr.price;
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buys++;
      buySol += tr.sol;
      byBuyer.set(tr.user, (byBuyer.get(tr.user) ?? 0) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    if (tr.price > high) high = tr.price;
    last = tr.price;
  }
  if (trades < CFG.minTradesInWindow) return false;
  if (buys < CFG.minBuysInWindow) return false;
  if (byBuyer.size < CFG.minBuyersInWindow) return false;
  if (buySol - sellSol < CFG.minNetInflowSol) return false;
  if (startPrice <= 0 || last <= 0) return false;
  const rise = last / startPrice - 1;
  if (rise < CFG.minPriceRise || rise > CFG.maxPriceRise) return false;
  if (last < high * CFG.minNearHigh) return false;
  // The newer half of the window must flow in at least as fast as the
  // older half: momentum is accelerating, not fading.
  if (netNew < netOld) return false;
  let top = 0;
  for (const v of byBuyer.values()) if (v > top) top = v;
  if (buySol > 0 && top > CFG.maxTopBuyerShare * buySol) return false;
  return true;
}

// ------------------------------------------------------------------ bot

const tapes = new Map<Pubkey, Tape>();
const open = new Map<Pubkey, Open>();
// Probe round trips in flight, by mint: false while buying, true once selling.
const probes = new Map<Pubkey, boolean>();
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12 };
    tapes.set(mint, t);
  }
  return t;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const txFeeSol = Number(state.txFeeLamports()) / LAMPORTS;
    const cap = state.hello.caps.max_orders_per_batch;
    const orders: OrderInput[] = [];

    // --- fold this batch's fills and events into the tapes ----------------
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }
    const traded = new Set<Pubkey>();
    const whaleDump = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / LAMPORTS,
          user: e.user,
          price: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
        });
        traded.add(e.mint);
        if (!e.is_buy && Number(e.sol_amount) / LAMPORTS >= CFG.whaleSellSol) whaleDump.add(e.mint);
      }
    }
    // Prune tapes to the longest window the strategy looks back over.
    const keep = Math.max(CFG.windowSlots, CFG.fadeWindowSlots) + 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, number>();
    for (const po of state.pending.values()) {
      pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
    }
    const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; realSol: number } | null => {
      const curve = state.curves.get(mint);
      if (curve === undefined) return null;
      const mk = marks.get(mint);
      return {
        vq: mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves,
        vt: mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves,
        realSol:
          (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS,
      };
    };

    // --- exits first: sell whole positions on the first exit trigger -----
    for (const [mint, o] of open) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          open.delete(mint);
          if (o.filled) tapeOf(mint).lastExitSlot = now;
          else tapeOf(mint).entries--;
        }
        continue;
      }
      o.filled = true;
      if (curve === undefined || curve.complete) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const value = valueOf(BigInt(pos.token_amount), r.vq, r.vt, txFeeSol);
      const cost = Number(pos.cost_lamports) / LAMPORTS;
      if (value > o.peakValueSol) o.peakValueSol = value;
      o.lastValueSol = value;
      let exit = o.exiting;
      if (!exit && value < cost * (1 - CFG.stopLoss)) exit = true;
      if (
        !exit &&
        o.peakValueSol >= cost * (1 + CFG.trailArm) &&
        value < o.peakValueSol * (1 - CFG.trailDrop)
      ) {
        exit = true;
      }
      if (!exit && netFlow(tapeOf(mint), now, CFG.fadeWindowSlots) < CFG.fadeNetSol) exit = true;
      if (!exit && whaleDump.has(mint)) exit = true;
      if (
        !exit &&
        now - o.openedSlot > CFG.maxHoldSlots &&
        value < cost * (1 + CFG.holdAnywayGain)
      ) {
        exit = true;
      }
      if (!exit) continue;
      o.exiting = true;
      let sellPending = false;
      for (const po of state.pending.values()) {
        if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlippageBps });
    }

    // --- probe round trips: sell the probe as soon as its buy has landed --
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: CFG.sellSlippageBps });
      if (!selling) probes.set(mint, true);
    }

    // --- entries and one add-on per position ------------------------------
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    let trendLeft = CFG.maxTrendPositions - open.size;
    let positionSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const r = reservesOf(mint);
      if (r === null) continue;
      const t = tapes.get(mint)!;
      const o = open.get(mint);
      const price = priceOf(r.vq, r.vt);
      let want: number;
      if (o === undefined) {
        if (trendLeft <= 0 || positionSlots <= 0) continue;
        if (t.entries >= CFG.maxEntriesPerCoin) continue;
        if (now - t.lastExitSlot < CFG.cooldownSlots) continue;
        if (!entrySignal(t, now, r.realSol)) continue;
        want = Math.min(CFG.firstBuySol, CFG.maxInvestedSol);
      } else {
        // Add-ons (CFG.maxAdds = 0, so this arm is currently off): one add,
        // into strength only — the position is winning, the price stepped up
        // from the last buy, and the tape still flows in.
        if (o.exiting || !o.filled || o.adds >= CFG.maxAdds) continue;
        if (o.investedSol >= CFG.maxInvestedSol - CFG.minBuySol) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (price < o.lastBuyPrice * 1.03) continue;
        if (o.lastValueSol < (Number(pos.cost_lamports) / LAMPORTS) * 1.05) continue;
        if (netFlow(t, now, CFG.windowSlots) <= 0) continue;
        if (r.realSol > CFG.maxRealSol) continue;
        want = Math.min(CFG.addBuySol, CFG.maxInvestedSol - o.investedSol);
      }
      const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want);
      if (amount > freeSol - txFeeSol) amount = freeSol - txFeeSol;
      if (amount < CFG.minBuySol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: SOL(amount),
        max_slippage_bps: CFG.buySlippageBps,
      });
      freeSol -= amount + txFeeSol;
      if (o === undefined) {
        open.set(mint, {
          openedSlot: now,
          peakValueSol: 0,
          investedSol: amount,
          adds: 0,
          filled: false,
          exiting: false,
          lastBuyPrice: price,
          lastValueSol: 0,
        });
        t.entries++;
        trendLeft--;
        positionSlots--;
      } else {
        o.investedSol += amount;
        o.adds++;
        o.lastBuyPrice = price;
      }
    }

    // --- guardrail pacing: open a probe when fills or coins lag ----------
    if (
      probes.size < CFG.maxProbes &&
      positionSlots > 0 &&
      firstBlockTime !== null &&
      lastBlockTime !== null
    ) {
      const pace = Math.min(1, (lastBlockTime - firstBlockTime) / CFG.paceSeconds);
      const needCoins = myCoins.size < Math.ceil(CFG.targetCoins * pace);
      const needFills = myFills < Math.ceil(CFG.targetFills * pace);
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= CFG.maxProbes) break;
          if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / LAMPORTS < CFG.probeMinRealSol) continue;
          if (freeSol < CFG.probeSol + 2 * txFeeSol) break;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: SOL(CFG.probeSol),
            max_slippage_bps: CFG.buySlippageBps,
          });
          probes.set(mint, false);
          freeSol -= CFG.probeSol + txFeeSol;
          positionSlots--;
        }
      }
    }

    return orders;
  },
});
