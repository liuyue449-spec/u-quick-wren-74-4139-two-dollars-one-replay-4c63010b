// Paper trading bot for the pump.fun bonding-curve replay.
//
// Idea: most new curves bleed out, a few run hard. So buy small and early
// into curves whose tape already shows a little real, spreading buy pressure
// (the 1%-of-reserve cap sizes the buy); one buy per coin, no adds. Then
// sell the whole position on a stop, a trailing give-back, fading flow, a
// hard take-profit, or a time limit, which frees the slot for the next
// coin. Tiny probe round trips keep the run over the guardrail pace
// (at least 20 coins with a round trip of at least 0.01 SOL each) when the
// main signal goes quiet. Late momentum entries were tried first on the
// dev window and lost far more: they buy the top.
//
// Everything here is deterministic: no clock, no randomness, no environment
// reads. Iteration is over insertion-ordered maps fed by the batch stream,
// so two runs on the same data decide the same orders.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;
const CURVE_FEE = 0.0125; // protocol 95 bps + creator 30 bps, as a share of the trade

export interface BotSettings {
  /** Slots of tape looked at for an entry. */
  entryWindow: number;
  /** Net SOL (buys minus sells) over the entry window needed to enter. */
  minNetSol: number;
  /** Buy trades in the entry window. */
  minBuys: number;
  /** Distinct buying wallets in the entry window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: lower bound. */
  minRise: number;
  /** Same rise: upper bound, skip curves that already ran too far. */
  maxRise: number;
  /** Newer-half net inflow must be at least this multiple of the older half. */
  accel: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Real SOL reserves at entry: lower and upper bound. */
  minRealSol: number;
  maxRealSol: number;
  /** Slots since CreateEvent before an entry is allowed. */
  minAgeSlots: number;
  /** Total SOL one position may ever take. */
  stakeSol: number;
  /** First buy of a position, in SOL. */
  firstBuySol: number;
  /** Each add-on buy, in SOL. */
  addBuySol: number;
  /** Smallest buy worth sending, in SOL. */
  minBuySol: number;
  /** Slippage allowed on buys, in bps; sells always go out wide open. */
  buySlippageBps: number;
  /** Exit when the position value falls this far below its cost (share). */
  stopLoss: number;
  /** Exit when the value falls this far below its peak (share). */
  trailBack: number;
  /** The trailing stop arms once value reaches cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when the value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Slots of tape for the fade exit. */
  fadeWindow: number;
  /** Exit when net SOL over the fade window falls below minus this. */
  fadeNetSol: number;
  /** Exit after this many slots held, unless the position is well up. */
  maxHoldSlots: number;
  /** The time limit does not apply while value is at least cost * (1 + holdIfUp). */
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be entered again. */
  cooldownSlots: number;
  /** Most entries per curve over the whole run. */
  maxEntriesPerCoin: number;
  /** Most main positions open at once; the rest of the position cap is for probes. */
  maxMainPositions: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets. */
  targetCoins: number;
  targetFills: number;
  paceSeconds: number;
  /** SOL per probe buy. */
  probeSol: number;
  /** Most probe round trips open at once. */
  maxProbes: number;
}

export const DEFAULT_SETTINGS: BotSettings = {
  entryWindow: 30,
  minNetSol: 2.0,
  minBuys: 2,
  minBuyers: 6,
  minRise: 0.12,
  maxRise: 3,
  accel: 0,
  nearHigh: 0,
  minRealSol: 0.3,
  maxRealSol: 80,
  minAgeSlots: 30,
  stakeSol: 0.05,
  firstBuySol: 0.05,
  addBuySol: 0.05,
  minBuySol: 0.01,
  buySlippageBps: 2000,
  stopLoss: 0.2,
  trailBack: 0.25,
  trailArm: 0.2,
  takeProfit: 0.6,
  fadeWindow: 20,
  fadeNetSol: 1.0,
  maxHoldSlots: 800,
  holdIfUp: 0.5,
  cooldownSlots: 120,
  maxEntriesPerCoin: 1,
  maxMainPositions: 5,
  maxExposureSol: 1,
  targetCoins: 25,
  targetFills: 120,
  paceSeconds: 21600,
  probeSol: 0.01,
  maxProbes: 1,
};

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface CurveTape {
  createdSlot: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface OpenPosition {
  openedSlot: number;
  peakValueSol: number;
  investedSol: number;
  exiting: boolean;
  sawFill: boolean;
  lastBuyPrice: number;
  lastValueSol: number;
}

/** Net SOL (buys minus sells) on a tape over the last `slots` slots. */
function netFlow(tape: CurveTape, now: number, slots: number): number {
  let net = 0;
  for (let i = tape.trades.length - 1; i >= 0; i--) {
    const trade = tape.trades[i]!;
    if (trade.slot <= now - slots) break;
    net += trade.isBuy ? trade.sol : -trade.sol;
  }
  return net;
}

/** Price of a curve from its virtual reserves: quote per token. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  const quote = Number(virtualQuote);
  const token = Number(virtualToken);
  if (token <= 0) return 0;
  return quote / token;
}

/** What selling `tokens` into the curve returns, in SOL, after curve and tx fees. */
function sellValueSol(
  tokens: bigint,
  virtualQuote: bigint,
  virtualToken: bigint,
  txFeeLamports: bigint,
): number {
  const t = Number(tokens);
  const vq = Number(virtualQuote);
  const vt = Number(virtualToken);
  if (t <= 0 || vt <= 0) return 0;
  const grossLamports = (t * vq) / (vt + t);
  const netLamports = grossLamports * (1 - CURVE_FEE) - Number(txFeeLamports);
  return netLamports / LAMPORTS_PER_SOL;
}

export function createPaperBot(s: BotSettings = DEFAULT_SETTINGS): Bot {
  const tapes = new Map<Pubkey, CurveTape>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips in flight, by mint. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  const keepSlots = Math.max(s.entryWindow, s.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): CurveTape => {
    let tape = tapes.get(mint);
    if (tape === undefined) {
      tape = { createdSlot: null, trades: [], entries: 0, lastExitSlot: -1e12 };
      tapes.set(mint, tape);
    }
    return tape;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entryOk = (tape: CurveTape, now: number, realSol: number): boolean => {
    if (realSol < s.minRealSol || realSol > s.maxRealSol) return false;
    if (tape.createdSlot === null || now - tape.createdSlot < s.minAgeSlots) return false;
    const from = now - s.entryWindow;
    const mid = now - s.entryWindow / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let lastPrice = 0;
    const buyers = new Map<string, number>();
    for (const trade of tape.trades) {
      if (trade.slot <= from) {
        startPrice = trade.price;
        continue;
      }
      if (startPrice < 0) startPrice = trade.price;
      const signed = trade.isBuy ? trade.sol : -trade.sol;
      if (trade.slot <= mid) netOld += signed;
      else netNew += signed;
      if (trade.isBuy) {
        buySol += trade.sol;
        buys++;
        buyers.set(trade.user, (buyers.get(trade.user) ?? 0) + trade.sol);
      } else {
        sellSol += trade.sol;
      }
      if (trade.price > high) high = trade.price;
      lastPrice = trade.price;
    }
    if (buys < s.minBuys || buyers.size < s.minBuyers) return false;
    if (buySol - sellSol < s.minNetSol) return false;
    if (startPrice <= 0 || lastPrice <= 0) return false;
    const rise = lastPrice / startPrice - 1;
    if (rise < s.minRise || rise > s.maxRise) return false;
    if (lastPrice < high * s.nearHigh) return false;
    if (netNew <= 0 || netNew < s.accel * netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();

      for (const fill of batch.fills) {
        if (fill.status === 'filled' && !fill.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(fill.mint);
        }
      }
      for (const event of batch.events) {
        if (event.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = event.block_time;
          if (lastBlockTime === null || event.block_time > lastBlockTime) lastBlockTime = event.block_time;
        }
        if (event.event === 'CreateEvent') {
          tapeOf(event.mint).createdSlot = event.slot;
        } else if (event.event === 'TradeEvent') {
          const tape = tapeOf(event.mint);
          tape.trades.push({
            slot: event.slot,
            isBuy: event.is_buy,
            sol: Number(event.sol_amount) / LAMPORTS_PER_SOL,
            user: event.user,
            price:
              Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
          });
          traded.add(event.mint);
        }
      }
      for (const mint of traded) {
        const tape = tapes.get(mint)!;
        let cut = 0;
        while (cut < tape.trades.length && tape.trades[cut]!.slot <= now - keepSlots) cut++;
        if (cut > 0) tape.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      const sellPending = new Set<Pubkey>();
      for (const pending of state.pending.values()) {
        pendingByMint.set(pending.order.mint, (pendingByMint.get(pending.order.mint) ?? 0) + 1);
        if (pending.order.side === 'sell') sellPending.add(pending.order.mint);
      }

      const orders: OrderInput[] = [];
      const orderCap = state.hello.caps.max_orders_per_batch;
      const txFee = state.txFeeLamports();
      const txSol = Number(txFee) / LAMPORTS_PER_SOL;

      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint; realSol: number } | null => {
        const mark = marks.get(mint);
        const curve = state.curves.get(mint);
        if (mark !== undefined) {
          return {
            vq: BigInt(mark.virtual_quote_reserves),
            vt: BigInt(mark.virtual_token_reserves),
            realSol: Number(mark.real_quote_reserves) / LAMPORTS_PER_SOL,
          };
        }
        if (curve === undefined) return null;
        return {
          vq: curve.virtual_quote_reserves,
          vt: curve.virtual_token_reserves,
          realSol: Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL,
        };
      };

      // Exits first: sell a whole position on the first exit trigger that fires.
      for (const [mint, pos] of open) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingByMint.has(mint)) {
            open.delete(mint);
            const tape = tapeOf(mint);
            if (pos.sawFill) tape.lastExitSlot = now;
            else tape.entries--;
          }
          continue;
        }
        pos.sawFill = true;
        if (curve === undefined || curve.complete) continue;
        const reserves = reservesOf(mint);
        if (reserves === null) continue;
        const value = sellValueSol(holding.token_amount, reserves.vq, reserves.vt, txFee);
        const cost = Number(holding.cost_lamports) / LAMPORTS_PER_SOL;
        if (value > pos.peakValueSol) pos.peakValueSol = value;
        pos.lastValueSol = value;
        const tape = tapeOf(mint);
        let exit = pos.exiting;
        if (!exit && value < cost * (1 - s.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + s.takeProfit)) exit = true;
        if (!exit && pos.peakValueSol >= cost * (1 + s.trailArm) && value < pos.peakValueSol * (1 - s.trailBack)) exit = true;
        if (!exit && netFlow(tape, now, s.fadeWindow) < -s.fadeNetSol) exit = true;
        if (!exit && now - pos.openedSlot > s.maxHoldSlots && value < cost * (1 + s.holdIfUp)) exit = true;
        if (!exit) continue;
        pos.exiting = true;
        if (sellPending.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const holding = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (holding === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= orderCap) break;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries and add-ons on curves that traded this batch.
      let freeSol = Number(state.freeCashLamports()) / LAMPORTS_PER_SOL;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = s.maxMainPositions - open.size;
      let exposureSol = 0;
      for (const [mint, pos] of open) {
        exposureSol += Math.max(
          pos.investedSol,
          Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS_PER_SOL,
        );
      }
      for (const mint of traded) {
        if (orders.length >= orderCap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const tape = tapes.get(mint)!;
        const pos = open.get(mint);
        const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        const realSol = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
        let wantSol: number;
        if (pos === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (tape.entries >= s.maxEntriesPerCoin || now - tape.lastExitSlot < s.cooldownSlots) continue;
          if (!entryOk(tape, now, realSol)) continue;
          wantSol = Math.min(s.firstBuySol, s.stakeSol);
        } else {
          // Add only into strength: the price stepped up from the last buy,
          // the position is at least flat, and inflow is still positive.
          if (pos.exiting || !pos.sawFill || pos.investedSol >= s.stakeSol - s.minBuySol) continue;
          const holding = state.positions.get(mint);
          if (holding === undefined) continue;
          if (price < pos.lastBuyPrice) continue;
          if (pos.lastValueSol < Number(holding.cost_lamports) / LAMPORTS_PER_SOL) continue;
          if (netFlow(tape, now, s.entryWindow) < s.minNetSol) continue;
          if (realSol > s.maxRealSol) continue;
          wantSol = Math.min(s.addBuySol, s.stakeSol - pos.investedSol);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS_PER_SOL;
        let amountSol = Math.min(capSol, wantSol, s.maxExposureSol - exposureSol);
        if (amountSol > freeSol - txSol) amountSol = freeSol - txSol;
        if (amountSol < s.minBuySol) continue;
        const lamports = BigInt(Math.floor(amountSol * LAMPORTS_PER_SOL));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: s.buySlippageBps });
        freeSol -= amountSol + txSol;
        exposureSol += amountSol;
        if (pos === undefined) {
          open.set(mint, {
            openedSlot: now,
            peakValueSol: 0,
            investedSol: amountSol,
            exiting: false,
            sawFill: false,
            lastBuyPrice: price,
            lastValueSol: 0,
          });
          tape.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          pos.investedSol += amountSol;
          pos.lastBuyPrice = price;
        }
      }

      // Guardrail pacing: when fills or coins lag the pace, open a tiny probe
      // round trip on a liquid curve and sell it as soon as the buy lands.
      if (probes.size < s.maxProbes && slotsLeft > 0 && firstBlockTime !== null && lastBlockTime !== null) {
        const pace = Math.min(1, (lastBlockTime - firstBlockTime) / s.paceSeconds);
        const needCoins = myCoins.size < Math.ceil(s.targetCoins * pace);
        const needFills = myFills < Math.ceil(s.targetFills * pace);
        if (needCoins || needFills) {
          const minRealSol = (s.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= orderCap || probes.size >= s.maxProbes) break;
            if (open.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL < minRealSol * 1.5) continue;
            if (freeSol < s.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(s.probeSol * LAMPORTS_PER_SOL)),
              max_slippage_bps: s.buySlippageBps,
            });
            probes.set(mint, false);
            freeSol -= s.probeSol + txSol;
          }
        }
      }

      return orders;
    },
  };
}
